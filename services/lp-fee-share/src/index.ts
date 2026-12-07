/**
 * LP fee share: once a week, pays the liquidity providers their share of the bridge fees (50 % by
 * default) by adding MRV to the Robinhood Chain vault's LP inventory with `replenish(lpAmount, 0)`.
 * That raises the value of every LP share; no shares are minted.
 *
 * Fees are read from the relayer's Postgres state (`bridge_messages`, status `Executed`, both
 * directions). Each covered transfer is linked to the payout that covered it, so a fee is never paid
 * twice. A payout whose transaction outcome is unknown halts the service until an operator checks it.
 *
 * Modes: LP_FEE_SHARE_MODE=dry-run (default) records what it would pay; `execute` signs with
 * LP_FEE_SHARE_PAYER_PRIVATE_KEY. The payer must hold the MRV and a little ETH for gas.
 */
import fs from "node:fs";
import http from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createPublicClient, createWalletClient, getAddress, http as viemHttp, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { remoteChainProfiles } from "@minerva-bridge/bridge-config";
import { decide, eligibleMessages, lpShareOf, nextPeriodEnd, periodEnd, type FeeMessage, type ShareSettings } from "./core.js";
import { countsAsReferral, isAddress, parseReferral, referralDues, type Attribution, type ReferralSettings } from "./referral.js";

const here = dirname(fileURLToPath(import.meta.url));
const record = JSON.parse(fs.readFileSync(resolve(here, "../../../deployments/robinhood.json"), "utf8")) as {
  chainId: number;
  mrvToken: Hex;
  contracts: { vault: Hex; depositAdapter?: Hex };
  lpFeeShare: { bps: number; payer: Hex; intervalSeconds: number; countsTransfersFrom: string };
  referralShare?: { bps: number; countsTransfersFrom: string; minPayoutWei: string; linkBase: string };
};

const env = (name: string) => process.env[name]?.trim() || undefined;
const mode = env("LP_FEE_SHARE_MODE") === "execute" ? "execute" : "dry-run";
const settings: ShareSettings = {
  bps: BigInt(env("LP_FEE_SHARE_BPS") ?? record.lpFeeShare.bps),
  intervalSeconds: Number(env("LP_FEE_SHARE_INTERVAL_SECONDS") ?? record.lpFeeShare.intervalSeconds),
  countsFrom: new Date(env("LP_FEE_SHARE_COUNTS_FROM") ?? record.lpFeeShare.countsTransfersFrom),
};
const referral: ReferralSettings | null = record.referralShare
  ? {
      bps: BigInt(env("REFERRAL_SHARE_BPS") ?? record.referralShare.bps),
      countsFrom: new Date(record.referralShare.countsTransfersFrom),
      minPayoutWei: BigInt(record.referralShare.minPayoutWei),
    }
  : null;
const linkBase = record.referralShare?.linkBase ?? "https://mainnet.minervachain.org/bridge/";
const minervaRpcUrl = env("MINERVA_RPC_URL") ?? "https://mainnet.minervachain.org/rpc";
const rpcUrl = env("LP_FEE_SHARE_RPC_URL") ?? env("BRIDGE_ROBINHOOD_RPC_URL") ?? remoteChainProfiles.robinhood.rpcUrl;
const dbUrl = env("RELAYER_DB_URL") ?? "postgres://minerva:minerva@127.0.0.1:5432/minerva_bridge";
const port = Number(env("LP_FEE_SHARE_PORT") ?? 18704);
const tickMs = Number(env("LP_FEE_SHARE_TICK_SECONDS") ?? 600) * 1000;
const minPayerEth = BigInt(env("LP_FEE_SHARE_MIN_PAYER_ETH_WEI") ?? "100000000000000"); // 0.0001 ETH
const vault = record.contracts.vault;
const mrv = record.mrvToken;

const key = env("LP_FEE_SHARE_PAYER_PRIVATE_KEY") as Hex | undefined;
const account = key ? privateKeyToAccount(key) : undefined;
const payer = (account?.address ?? record.lpFeeShare.payer) as Hex;
if (account && account.address.toLowerCase() !== record.lpFeeShare.payer.toLowerCase()) {
  throw new Error(`LP_FEE_SHARE_PAYER_PRIVATE_KEY belongs to ${account.address}, the deployment record names ${record.lpFeeShare.payer}`);
}
if (mode === "execute" && !account) throw new Error("LP_FEE_SHARE_MODE=execute needs LP_FEE_SHARE_PAYER_PRIVATE_KEY");

const chain = {
  id: record.chainId,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
} as const;
const client = createPublicClient({ chain, transport: viemHttp(rpcUrl) });
const minervaClient = createPublicClient({ transport: viemHttp(minervaRpcUrl) });
const wallet = account ? createWalletClient({ account, chain, transport: viemHttp(rpcUrl) }) : undefined;

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
]);
const vaultAbi = parseAbi([
  "function totalShares() view returns (uint256)",
  "function sharesOf(address) view returns (uint256)",
  "function availableLiquidity() view returns (uint256)",
  "function ledger() view returns (uint256 lp, uint256 protocol, uint256 queuedWithdrawals, uint256 reserved, uint256 balance)",
  "function replenish(uint256 lpAmount, uint256 protocolAmount)",
]);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lp_fee_share_payouts (
    id SERIAL PRIMARY KEY,
    period_end TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    fee_total NUMERIC(78, 0) NOT NULL DEFAULT 0,
    lp_amount NUMERIC(78, 0) NOT NULL DEFAULT 0,
    payer TEXT NOT NULL,
    payer_nonce BIGINT,
    approve_tx TEXT,
    replenish_tx TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS lp_fee_share_payouts_period_idx ON lp_fee_share_payouts (period_end)`,
  `CREATE TABLE IF NOT EXISTS lp_fee_share_messages (
    message_hash TEXT PRIMARY KEY,
    payout_id INTEGER NOT NULL REFERENCES lp_fee_share_payouts (id)
  )`,
  // One row per executed transfer once its source call was read; referrer is NULL when none counts.
  `CREATE TABLE IF NOT EXISTS referral_attributions (
    message_hash TEXT PRIMARY KEY,
    referrer TEXT,
    named_referrer TEXT,
    fee NUMERIC(78, 0) NOT NULL,
    first_observed_at TIMESTAMPTZ NOT NULL,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS referral_attributions_referrer_idx ON referral_attributions (referrer)`,
  `CREATE TABLE IF NOT EXISTS referral_payouts (
    id SERIAL PRIMARY KEY,
    period_end TIMESTAMPTZ NOT NULL,
    referrer TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    fee_total NUMERIC(78, 0) NOT NULL DEFAULT 0,
    amount NUMERIC(78, 0) NOT NULL DEFAULT 0,
    payer TEXT NOT NULL,
    payer_nonce BIGINT,
    tx TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS referral_payouts_referrer_idx ON referral_payouts (referrer, period_end)`,
  `CREATE TABLE IF NOT EXISTS referral_messages (
    message_hash TEXT PRIMARY KEY,
    payout_id INTEGER NOT NULL REFERENCES referral_payouts (id)
  )`,
];

/** Statuses that close a week. `deferred` and `dry-run` do not link transfers, so their fees stay owed. */
const SETTLED = ["paid", "skipped", "deferred", "dry-run"];
const OPEN = ["pending", "sent"];

interface Status {
  service: "lp-fee-share";
  mode: string;
  bps: number;
  payer: string;
  vault: string;
  intervalSeconds: number;
  countsFrom: string;
  nextPayoutAt: string;
  owedMrvWei: string;
  payerMrvWei: string | null;
  payerEthWei: string | null;
  totalShares: string | null;
  halted: string | null;
  referralError: string | null;
  lastPayout: Record<string, unknown> | null;
  checkedAt: string | null;
  error: string | null;
}

const status: Status = {
  service: "lp-fee-share",
  mode,
  bps: Number(settings.bps),
  payer,
  vault,
  intervalSeconds: settings.intervalSeconds,
  countsFrom: settings.countsFrom.toISOString(),
  nextPayoutAt: nextPeriodEnd(new Date(), settings.intervalSeconds).toISOString(),
  owedMrvWei: "0",
  payerMrvWei: null,
  payerEthWei: null,
  totalShares: null,
  halted: null,
  referralError: null,
  lastPayout: null,
  checkedAt: null,
  error: null,
};

async function withDb<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: dbUrl });
  await db.connect();
  try {
    for (const statement of SCHEMA) await db.query(statement);
    return await fn(db);
  } finally {
    await db.end().catch(() => undefined);
  }
}

async function executedMessages(db: pg.Client): Promise<FeeMessage[]> {
  const rows = await db.query(
    "SELECT message_hash, fee::text AS fee, first_observed_at FROM bridge_messages WHERE status = 'Executed' AND first_observed_at >= $1",
    [settings.countsFrom],
  );
  return rows.rows.map((r) => ({ messageHash: String(r.message_hash).toLowerCase(), fee: BigInt(r.fee), firstObservedAt: new Date(r.first_observed_at) }));
}

async function paidHashes(db: pg.Client): Promise<Set<string>> {
  const rows = await db.query("SELECT message_hash FROM lp_fee_share_messages");
  return new Set(rows.rows.map((r) => String(r.message_hash).toLowerCase()));
}

async function chainView() {
  const [totalShares, payerMrv, payerEth] = await Promise.all([
    client.readContract({ address: vault, abi: vaultAbi, functionName: "totalShares" }),
    client.readContract({ address: mrv, abi: erc20, functionName: "balanceOf", args: [payer] }),
    client.getBalance({ address: payer }),
  ]);
  return { totalShares, payerMrv, payerEth, minPayerEth };
}

/** Finishes or halts on a payout left open by a crash: a fee may be paid only once. */
async function reconcileOpen(db: pg.Client): Promise<boolean> {
  const open = await db.query("SELECT * FROM lp_fee_share_payouts WHERE status = ANY($1) ORDER BY id", [OPEN]);
  for (const row of open.rows) {
    if (row.replenish_tx) {
      const receipt = await client.getTransactionReceipt({ hash: row.replenish_tx as Hex }).catch(() => null);
      if (!receipt) {
        status.halted = `payout ${row.id}: replenish ${row.replenish_tx} has no receipt yet`;
        return false;
      }
      if (receipt.status === "success") {
        await db.query("UPDATE lp_fee_share_payouts SET status = 'paid', updated_at = now() WHERE id = $1", [row.id]);
      } else {
        await db.query("BEGIN");
        await db.query("DELETE FROM lp_fee_share_messages WHERE payout_id = $1", [row.id]);
        await db.query("UPDATE lp_fee_share_payouts SET status = 'failed', error = 'replenish reverted', updated_at = now() WHERE id = $1", [row.id]);
        await db.query("COMMIT");
      }
      continue;
    }
    // No replenish hash was stored. If the payer's nonce moved past the approve, a transaction may be
    // in flight that this service did not record: stop and let an operator look.
    const nonce = await client.getTransactionCount({ address: payer, blockTag: "pending" });
    const sentApproveOnly = row.approve_tx ? 1 : 0;
    if (row.payer_nonce !== null && BigInt(nonce) > BigInt(row.payer_nonce) + BigInt(sentApproveOnly)) {
      await db.query("UPDATE lp_fee_share_payouts SET status = 'unknown', updated_at = now() WHERE id = $1", [row.id]);
      status.halted = `payout ${row.id}: the payer's nonce moved without a recorded replenish; check the payer's transactions, then set the row to paid or failed`;
      return false;
    }
    await db.query("BEGIN");
    await db.query("DELETE FROM lp_fee_share_messages WHERE payout_id = $1", [row.id]);
    await db.query("UPDATE lp_fee_share_payouts SET status = 'failed', error = 'interrupted before replenish', updated_at = now() WHERE id = $1", [row.id]);
    await db.query("COMMIT");
  }
  const unknown = await db.query("SELECT id FROM lp_fee_share_payouts WHERE status = 'unknown' LIMIT 1");
  if (unknown.rows.length) {
    status.halted = `payout ${unknown.rows[0].id} is in status unknown; an operator must resolve it`;
    return false;
  }
  status.halted = null;
  return true;
}

async function insertPayout(db: pg.Client, end: Date, kind: string, reason: string, feeTotal: bigint, lpAmount: bigint, messages: FeeMessage[], link: boolean) {
  await db.query("BEGIN");
  const inserted = await db.query(
    "INSERT INTO lp_fee_share_payouts (period_end, status, reason, message_count, fee_total, lp_amount, payer) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    [end, kind, reason, messages.length, feeTotal.toString(), lpAmount.toString(), payer],
  );
  if (link) {
    for (const m of messages) await db.query("INSERT INTO lp_fee_share_messages (message_hash, payout_id) VALUES ($1, $2)", [m.messageHash, inserted.rows[0].id]);
  }
  await db.query("COMMIT");
  return Number(inserted.rows[0].id);
}

async function pay(db: pg.Client, end: Date, messages: FeeMessage[], feeTotal: bigint, lpAmount: bigint) {
  if (!wallet || !account) throw new Error("no payer key");
  const nonce = await client.getTransactionCount({ address: payer, blockTag: "pending" });
  const id = await insertPayout(db, end, "pending", `${messages.length} executed transfers`, feeTotal, lpAmount, messages, true);
  await db.query("UPDATE lp_fee_share_payouts SET payer_nonce = $2 WHERE id = $1", [id, nonce]);
  try {
    const approve = await wallet.writeContract({ address: mrv, abi: erc20, functionName: "approve", args: [vault, lpAmount], chain, account });
    await db.query("UPDATE lp_fee_share_payouts SET approve_tx = $2, updated_at = now() WHERE id = $1", [id, approve]);
    const approveReceipt = await client.waitForTransactionReceipt({ hash: approve });
    if (approveReceipt.status !== "success") throw new Error(`approve ${approve} reverted`);
    const replenish = await wallet.writeContract({ address: vault, abi: vaultAbi, functionName: "replenish", args: [lpAmount, 0n], chain, account });
    await db.query("UPDATE lp_fee_share_payouts SET status = 'sent', replenish_tx = $2, updated_at = now() WHERE id = $1", [id, replenish]);
    const receipt = await client.waitForTransactionReceipt({ hash: replenish });
    if (receipt.status !== "success") throw new Error(`replenish ${replenish} reverted`);
    await db.query("UPDATE lp_fee_share_payouts SET status = 'paid', updated_at = now() WHERE id = $1", [id]);
    console.log(`[lp-fee-share] paid ${lpAmount} wei MRV to LPs for the week ending ${end.toISOString()} (tx ${replenish})`);
  } catch (error) {
    // Leave the row open; reconcileOpen decides from the chain whether it was paid.
    const message = error instanceof Error ? error.message : String(error);
    await db.query("UPDATE lp_fee_share_payouts SET error = $2, updated_at = now() WHERE id = $1", [id, message.slice(0, 500)]);
    throw error;
  }
}


// ------------------------------------------------------------------------------------- referrals

/** Addresses that can never be referrers: the payer and the bridge's own contracts. */
const excludedReferrers = new Set(
  [payer, vault, mrv, record.contracts.depositAdapter, "0x0000000000000000000000000000000000000303"].filter((a): a is Hex => Boolean(a)).map((a) => a.toLowerCase()),
);

type RawRequest = (args: { method: string; params: unknown[] }) => Promise<unknown>;

/** Reads the source call of every executed transfer not yet checked and records its referrer, if any. */
async function attribute(db: pg.Client) {
  if (!referral) return;
  const rows = await db.query(
    `SELECT m.message_hash, m.source_chain_id, m.source_tx_hash, m.sender, m.recipient, m.fee::text AS fee, m.first_observed_at
       FROM bridge_messages m
       LEFT JOIN referral_attributions r ON r.message_hash = lower(m.message_hash)
      WHERE m.status = 'Executed' AND m.first_observed_at >= $1 AND r.message_hash IS NULL
      ORDER BY m.first_observed_at
      LIMIT 200`,
    [referral.countsFrom],
  );
  for (const row of rows.rows) {
    const source = Number(row.source_chain_id) === record.chainId ? client : minervaClient;
    const tx = (await (source.request as unknown as RawRequest)({ method: "eth_getTransactionByHash", params: [row.source_tx_hash] })) as { input?: string } | null;
    if (!tx) continue; // the node does not serve it (yet): try again next tick
    const named = parseReferral(tx.input);
    const counted = countsAsReferral(named, String(row.sender), String(row.recipient), excludedReferrers) ? named : null;
    await db.query(
      "INSERT INTO referral_attributions (message_hash, referrer, named_referrer, fee, first_observed_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (message_hash) DO NOTHING",
      [String(row.message_hash).toLowerCase(), counted, named, row.fee, row.first_observed_at],
    );
  }
}

async function attributions(db: pg.Client): Promise<Attribution[]> {
  const rows = await db.query("SELECT message_hash, referrer, fee::text AS fee, first_observed_at FROM referral_attributions WHERE referrer IS NOT NULL");
  return rows.rows.map((r) => ({ messageHash: String(r.message_hash), referrer: String(r.referrer), fee: BigInt(r.fee), firstObservedAt: new Date(r.first_observed_at) }));
}

async function referralPaidHashes(db: pg.Client): Promise<Set<string>> {
  const rows = await db.query("SELECT message_hash FROM referral_messages");
  return new Set(rows.rows.map((r) => String(r.message_hash).toLowerCase()));
}

async function unlinkReferral(db: pg.Client, id: number, error: string) {
  await db.query("BEGIN");
  await db.query("DELETE FROM referral_messages WHERE payout_id = $1", [id]);
  await db.query("UPDATE referral_payouts SET status = 'failed', error = $2, updated_at = now() WHERE id = $1", [id, error]);
  await db.query("COMMIT");
}

/** Same crash rule as the LP payouts: a referral fee is paid at most once, and doubt halts the service. */
async function reconcileReferrals(db: pg.Client): Promise<boolean> {
  const open = await db.query("SELECT * FROM referral_payouts WHERE status = ANY($1) ORDER BY id", [OPEN]);
  for (const row of open.rows) {
    if (row.tx) {
      const receipt = await client.getTransactionReceipt({ hash: row.tx as Hex }).catch(() => null);
      if (!receipt) {
        status.halted = `referral payout ${row.id}: transfer ${row.tx} has no receipt yet`;
        return false;
      }
      if (receipt.status === "success") await db.query("UPDATE referral_payouts SET status = 'paid', updated_at = now() WHERE id = $1", [row.id]);
      else await unlinkReferral(db, row.id, "transfer reverted");
      continue;
    }
    const nonce = await client.getTransactionCount({ address: payer, blockTag: "pending" });
    if (row.payer_nonce !== null && BigInt(nonce) > BigInt(row.payer_nonce)) {
      await db.query("UPDATE referral_payouts SET status = 'unknown', updated_at = now() WHERE id = $1", [row.id]);
      status.halted = `referral payout ${row.id}: the payer's nonce moved without a recorded transfer; check the payer's transactions, then set the row to paid or failed`;
      return false;
    }
    await unlinkReferral(db, row.id, "interrupted before transfer");
  }
  const unknown = await db.query("SELECT id FROM referral_payouts WHERE status = 'unknown' LIMIT 1");
  if (unknown.rows.length) {
    status.halted = `referral payout ${unknown.rows[0].id} is in status unknown; an operator must resolve it`;
    return false;
  }
  return true;
}

async function insertReferralPayout(db: pg.Client, end: Date, referrer: string, kind: string, reason: string, feeTotal: bigint, amount: bigint, messages: Attribution[], nonce: number | null) {
  await db.query("BEGIN");
  const inserted = await db.query(
    "INSERT INTO referral_payouts (period_end, referrer, status, reason, message_count, fee_total, amount, payer, payer_nonce) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
    [end, referrer, kind, reason, messages.length, feeTotal.toString(), amount.toString(), payer, nonce],
  );
  const id = Number(inserted.rows[0].id);
  for (const m of messages) await db.query("INSERT INTO referral_messages (message_hash, payout_id) VALUES ($1, $2)", [m.messageHash.toLowerCase(), id]);
  await db.query("COMMIT");
  return id;
}

/** Pays every referrer owed at least the minimum for transfers before `end`, one MRV transfer each. */
async function settleReferrals(db: pg.Client, end: Date) {
  if (!referral || end.getTime() <= referral.countsFrom.getTime()) return;
  const { due } = referralDues(await attributions(db), await referralPaidHashes(db), referral, end);
  if (!due.length) return;
  let balance = await client.readContract({ address: mrv, abi: erc20, functionName: "balanceOf", args: [payer] });
  const eth = await client.getBalance({ address: payer });
  for (const d of due) {
    const decided = await db.query("SELECT 1 FROM referral_payouts WHERE period_end = $1 AND referrer = $2 AND status = ANY($3) LIMIT 1", [end, d.referrer, [...SETTLED, "unknown"]]);
    if (decided.rows.length) continue;
    if (mode !== "execute") {
      await insertReferralPayout(db, end, d.referrer, "dry-run", "dry-run mode: would pay", d.feeTotal, d.amount, [], null);
      console.log(`[lp-fee-share] dry run: would pay referrer ${d.referrer} ${d.amount} wei MRV`);
      continue;
    }
    if (balance < d.amount || eth < minPayerEth) {
      const reason = balance < d.amount ? "the payer holds less MRV than this referral share" : "the payer has too little ETH for gas";
      await insertReferralPayout(db, end, d.referrer, "deferred", reason, d.feeTotal, d.amount, [], null);
      continue;
    }
    if (!wallet || !account) throw new Error("no payer key");
    const nonce = await client.getTransactionCount({ address: payer, blockTag: "pending" });
    const id = await insertReferralPayout(db, end, d.referrer, "pending", `${d.messages.length} referred transfers`, d.feeTotal, d.amount, d.messages, nonce);
    try {
      const tx = await wallet.writeContract({ address: mrv, abi: erc20, functionName: "transfer", args: [d.referrer as Hex, d.amount], chain, account });
      await db.query("UPDATE referral_payouts SET status = 'sent', tx = $2, updated_at = now() WHERE id = $1", [id, tx]);
      const receipt = await client.waitForTransactionReceipt({ hash: tx });
      if (receipt.status !== "success") throw new Error(`transfer ${tx} reverted`);
      await db.query("UPDATE referral_payouts SET status = 'paid', updated_at = now() WHERE id = $1", [id]);
      balance -= d.amount;
      console.log(`[lp-fee-share] paid referrer ${d.referrer} ${d.amount} wei MRV for the week ending ${end.toISOString()} (tx ${tx})`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await db.query("UPDATE referral_payouts SET error = $2, updated_at = now() WHERE id = $1", [id, message.slice(0, 500)]);
      throw error;
    }
  }
}

export async function tick(now = new Date()): Promise<void> {
  await withDb(async (db) => {
    status.nextPayoutAt = nextPeriodEnd(now, settings.intervalSeconds).toISOString();
    const view = await chainView();
    status.payerMrvWei = view.payerMrv.toString();
    status.payerEthWei = view.payerEth.toString();
    status.totalShares = view.totalShares.toString();

    const messages = await executedMessages(db);
    const owedNow = eligibleMessages(messages, await paidHashes(db), settings, now);
    status.owedMrvWei = lpShareOf(owedNow, settings.bps).lpAmount.toString();

    // Reading referrals is read-only; a slow node must not hold up the LP payout.
    try {
      await attribute(db);
      status.referralError = null;
    } catch (error) {
      status.referralError = error instanceof Error ? error.message : String(error);
    }

    if (!(await reconcileOpen(db))) return;
    if (!(await reconcileReferrals(db))) return;

    const end = periodEnd(now, settings.intervalSeconds);
    const decided = await db.query("SELECT 1 FROM lp_fee_share_payouts WHERE period_end = $1 AND status = ANY($2) LIMIT 1", [end, [...SETTLED, "unknown"]]);
    const eligible = eligibleMessages(messages, await paidHashes(db), settings, end);
    const decision = decide(end, decided.rows.length > 0, eligible, settings, view);

    if (decision.kind === "wait") {
      // Nothing for the LPs this tick.
    } else if (decision.kind === "skip") {
      await insertPayout(db, end, "skipped", decision.reason, 0n, 0n, decision.messages, true);
    } else if (decision.kind === "defer") {
      await insertPayout(db, end, "deferred", decision.reason, decision.feeTotal, decision.lpAmount, [], false);
      console.log(`[lp-fee-share] week ending ${end.toISOString()} deferred: ${decision.reason}`);
    } else if (mode !== "execute") {
      await insertPayout(db, end, "dry-run", "dry-run mode: would pay", decision.feeTotal, decision.lpAmount, decision.messages, false);
      console.log(`[lp-fee-share] dry run: would pay ${decision.lpAmount} wei MRV for the week ending ${end.toISOString()}`);
    } else {
      await pay(db, end, decision.messages, decision.feeTotal, decision.lpAmount);
    }

    const last = await db.query("SELECT id, period_end, status, reason, message_count, fee_total::text, lp_amount::text, replenish_tx FROM lp_fee_share_payouts ORDER BY id DESC LIMIT 1");
    status.lastPayout = last.rows[0] ?? null;

    await settleReferrals(db, end);
  });
}

async function payouts(): Promise<unknown[]> {
  return withDb(async (db) => {
    const rows = await db.query(
      "SELECT id, period_end, status, reason, message_count, fee_total::text, lp_amount::text, replenish_tx, created_at FROM lp_fee_share_payouts ORDER BY id DESC LIMIT 100",
    );
    return rows.rows;
  });
}

// ----------------------------------------------------------------------------------- public reads

const DIRECTIONS = ["minerva_to_robinhood", "robinhood_to_minerva"] as const;
const WEEKS = 12;
let statsCache: { at: number; body: unknown } | null = null;

async function vaultView() {
  const [ledger, totalShares, available] = await Promise.all([
    client.readContract({ address: vault, abi: vaultAbi, functionName: "ledger" }),
    client.readContract({ address: vault, abi: vaultAbi, functionName: "totalShares" }),
    client.readContract({ address: vault, abi: vaultAbi, functionName: "availableLiquidity" }),
  ]);
  const [lp, protocol, queued, reserved] = ledger;
  return { lp, protocol, queued, reserved, totalShares, available };
}

const owedReferralWei = (fees: bigint) => (referral ? (fees * referral.bps) / 10_000n : 0n);

/** Everything the stats page and the wallet's Earn tab show, cached for a minute. */
export async function stats(): Promise<unknown> {
  if (statsCache && Date.now() - statsCache.at < 60_000) return statsCache.body;
  const v = await vaultView();
  const body = await withDb(async (db) => {
    const interval = settings.intervalSeconds;
    const lastEnd = nextPeriodEnd(new Date(), interval);
    const firstStart = new Date(lastEnd.getTime() - WEEKS * interval * 1000);

    const totals = await db.query(
      "SELECT direction, count(*)::int AS count, coalesce(sum(amount), 0)::text AS volume, coalesce(sum(fee), 0)::text AS fees FROM bridge_messages WHERE status = 'Executed' GROUP BY direction",
    );
    const byDirection = Object.fromEntries(
      DIRECTIONS.map((d) => {
        const row = totals.rows.find((r) => r.direction === d);
        // Transfer times are not shown: the relayer's rows do not keep a completion time.
        return [d, { count: row?.count ?? 0, volumeWei: row?.volume ?? "0", feesWei: row?.fees ?? "0", medianSeconds: null }];
      }),
    );
    const sum = (key: "count" | "volume" | "fees") => totals.rows.reduce((acc, r) => acc + BigInt(r[key]), 0n);

    const weekRows = await db.query(
      "SELECT floor(extract(epoch FROM first_observed_at) / $1)::bigint AS bucket, count(*)::int AS count, sum(amount)::text AS volume, sum(fee)::text AS fees FROM bridge_messages WHERE status = 'Executed' AND first_observed_at >= $2 GROUP BY 1",
      [interval, firstStart],
    );
    const lpPaid = await db.query("SELECT period_end, lp_amount::text AS amount, replenish_tx FROM lp_fee_share_payouts WHERE status = 'paid' ORDER BY period_end DESC");
    const refPaid = await db.query("SELECT period_end, sum(amount)::text AS amount FROM referral_payouts WHERE status = 'paid' GROUP BY period_end");
    const weeks = Array.from({ length: WEEKS }, (_, i) => {
      const end = new Date(lastEnd.getTime() - (WEEKS - 1 - i) * interval * 1000);
      const start = new Date(end.getTime() - interval * 1000);
      const bucket = String(Math.floor(start.getTime() / 1000 / interval));
      const row = weekRows.rows.find((r) => String(r.bucket) === bucket);
      const paidAt = (rows: { period_end: Date; amount: string }[]) =>
        rows.filter((r) => new Date(r.period_end).getTime() === end.getTime()).reduce((acc, r) => acc + BigInt(r.amount), 0n).toString();
      return {
        start: start.toISOString(),
        end: end.toISOString(),
        count: row?.count ?? 0,
        volumeWei: row?.volume ?? "0",
        feesWei: row?.fees ?? "0",
        lpPaidWei: paidAt(lpPaid.rows),
        referralPaidWei: paidAt(refPaid.rows),
      };
    });

    const refTotals = await db.query(
      `SELECT count(*)::int AS transfers, count(DISTINCT referrer)::int AS referrers,
              coalesce(sum(fee) FILTER (WHERE message_hash NOT IN (SELECT message_hash FROM referral_messages)), 0)::text AS unpaid_fees
         FROM referral_attributions WHERE referrer IS NOT NULL`,
    );
    const refPaidTotal = refPaid.rows.reduce((acc, r) => acc + BigInt(r.amount), 0n);

    return {
      updatedAt: new Date().toISOString(),
      vault: {
        address: vault,
        chainId: record.chainId,
        lpInventoryWei: v.lp.toString(),
        protocolInventoryWei: v.protocol.toString(),
        reservedWei: v.reserved.toString(),
        queuedWithdrawalsWei: v.queued.toString(),
        availableWei: v.available.toString(),
        totalShares: v.totalShares.toString(),
        shareValueWei: (v.totalShares > 0n ? (v.lp * 10n ** 18n) / v.totalShares : 10n ** 18n).toString(),
      },
      lpShare: {
        bps: Number(settings.bps),
        payer,
        intervalSeconds: interval,
        countsFrom: settings.countsFrom.toISOString(),
        nextPayoutAt: nextPeriodEnd(new Date(), interval).toISOString(),
        paidTotalWei: lpPaid.rows.reduce((acc, r) => acc + BigInt(r.amount), 0n).toString(),
        owedWei: status.owedMrvWei,
        payouts: lpPaid.rows.slice(0, 20).map((r) => ({ periodEnd: new Date(r.period_end).toISOString(), amountWei: r.amount, tx: r.replenish_tx })),
      },
      referral: referral
        ? {
            bps: Number(referral.bps),
            minPayoutWei: referral.minPayoutWei.toString(),
            countsFrom: referral.countsFrom.toISOString(),
            paidTotalWei: refPaidTotal.toString(),
            owedWei: owedReferralWei(BigInt(refTotals.rows[0].unpaid_fees)).toString(),
            referrers: refTotals.rows[0].referrers,
            referredTransfers: refTotals.rows[0].transfers,
          }
        : null,
      transfers: { count: Number(sum("count")), volumeWei: sum("volume").toString(), feesWei: sum("fees").toString(), byDirection },
      weeks,
    };
  });
  statsCache = { at: Date.now(), body };
  return body;
}

export async function lpPosition(address: Hex) {
  const [shares, v] = await Promise.all([client.readContract({ address: vault, abi: vaultAbi, functionName: "sharesOf", args: [address] }), vaultView()]);
  return {
    address: getAddress(address),
    shares: shares.toString(),
    valueWei: (v.totalShares > 0n ? (shares * v.lp) / v.totalShares : 0n).toString(),
    shareOfPoolBps: v.totalShares > 0n ? Number((shares * 10_000n) / v.totalShares) : 0,
  };
}

export async function referrerView(address: Hex) {
  const key = address.toLowerCase();
  return withDb(async (db) => {
    const totals = await db.query(
      `SELECT count(*)::int AS transfers, coalesce(sum(m.amount), 0)::text AS volume, coalesce(sum(r.fee), 0)::text AS fees,
              coalesce(sum(r.fee) FILTER (WHERE r.message_hash NOT IN (SELECT message_hash FROM referral_messages)), 0)::text AS unpaid_fees
         FROM referral_attributions r JOIN bridge_messages m ON lower(m.message_hash) = r.message_hash
        WHERE r.referrer = $1`,
      [key],
    );
    const payoutRows = await db.query(
      "SELECT period_end, amount::text AS amount, tx, status FROM referral_payouts WHERE referrer = $1 AND status IN ('paid', 'sent', 'pending') ORDER BY period_end DESC LIMIT 50",
      [key],
    );
    const t = totals.rows[0];
    return {
      address: getAddress(address),
      link: `${linkBase}?ref=${getAddress(address)}`,
      referredTransfers: t.transfers,
      volumeWei: t.volume,
      feesWei: t.fees,
      paidWei: payoutRows.rows.filter((r) => r.status === "paid").reduce((acc, r) => acc + BigInt(r.amount), 0n).toString(),
      owedWei: owedReferralWei(BigInt(t.unpaid_fees)).toString(),
      payouts: payoutRows.rows.map((r) => ({ periodEnd: new Date(r.period_end).toISOString(), amountWei: r.amount, tx: r.tx, status: r.status })),
    };
  });
}

function serve() {
  http
    .createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const send = (code: number, body: unknown) => {
        response.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
        response.end(JSON.stringify(body));
      };
      try {
        if (url.pathname === "/health" || url.pathname === "/") return send(200, { ok: !status.halted && !status.error, ...status });
        if (url.pathname === "/payouts") return send(200, { payouts: await payouts() });
        if (url.pathname === "/stats") return send(200, await stats());
        const [, kind, address] = url.pathname.split("/");
        if (kind === "lp" || kind === "referrals") {
          if (!address || !isAddress(address)) return send(400, { error: "expected /" + kind + "/<0x address>" });
          return send(200, kind === "lp" ? await lpPosition(address as Hex) : await referrerView(address as Hex));
        }
        return send(404, { error: "not found" });
      } catch (error) {
        return send(500, { error: error instanceof Error ? error.message : String(error) });
      }
    })
    .listen(port, () => console.log(`[lp-fee-share] ${mode} mode, ${settings.bps} bps to LPs, payer ${payer}, listening on :${port}${referral ? `, referrals ${referral.bps} bps` : ""}`));
}

async function loop() {
  try {
    await tick();
    status.error = null;
  } catch (error) {
    status.error = error instanceof Error ? error.message : String(error);
    console.error(`[lp-fee-share] ${status.error}`);
  } finally {
    status.checkedAt = new Date().toISOString();
    setTimeout(loop, tickMs);
  }
}

if (process.env.NODE_ENV !== "test") {
  serve();
  void loop();
}
