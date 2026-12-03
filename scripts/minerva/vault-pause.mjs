#!/usr/bin/env node
// Sets the pause flags of a MinervaNativeBridgeVault from the bridge admin PQ account.
//
//   node scripts/minerva/vault-pause.mjs --vault 0x... [--global] [--locks] [--releases] [--refunds] [--refund-only] [--broadcast]
//
// Flags present are set to true, absent ones to false (setPauseState writes all five). Reads the
// same env and secret files as deploy-native-bridge.mjs; prints nothing secret. Used to retire a
// vault: `--locks` leaves releases, settlements and refunds open while no new lock can be made.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { encodeFunctionData, decodeFunctionResult, getAddress, parseAbi } = await import(pathToFileURL(resolve(rootDir, "node_modules/viem/_esm/index.js")).href);
const pq = await import(pathToFileURL(resolve(rootDir, "packages/minerva-pq-tx/dist/index.js")).href);

const flag = (name) => process.argv.includes(name);
const argValue = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const log = (m) => process.stdout.write(`[vault-pause] ${m}\n`);
const fail = (m) => { process.stderr.write(`[vault-pause] ${m}\n`); process.exit(1); };
const expandHome = (p) => p.replace(/^~(?=$|\/)/, homedir());

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = raw.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m || raw.trim().startsWith("#") || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
}
loadEnvFile(resolve(argValue("--env-file") ?? process.env.MINERVA_BRIDGE_ENV_FILE ?? resolve(rootDir, ".env.testnet.local")));
for (const f of (process.env.MINERVA_BRIDGE_SECRETS_FILES ?? [resolve(homedir(), ".minerva/bridge-deployer.env"), resolve(homedir(), ".minerva/bridge-testnet-keys.env")].join(":")).split(":").map(expandHome).filter(Boolean)) loadEnvFile(f);

const rpcUrl = process.env.MINERVA_RPC_URL ?? fail("MINERVA_RPC_URL is required");
const chainId = Number(process.env.MINERVA_CHAIN_ID ?? fail("MINERVA_CHAIN_ID is required"));
const vault = getAddress(argValue("--vault") ?? fail("--vault is required"));
const seed = process.env.MINERVA_BRIDGE_ADMIN_PQ_SEED ?? fail("MINERVA_BRIDGE_ADMIN_PQ_SEED is required");
const keypair = pq.generateMLDSA65KeyPair(seed);
const admin = { ...keypair, salt: pq.MINERVA_ZERO_HASH, address: getAddress(pq.deriveMinervaPQAccountAddress(keypair.publicKey, pq.MINERVA_ZERO_HASH)) };
const state = [flag("--global"), flag("--locks"), flag("--releases"), flag("--refunds"), flag("--refund-only")];
const abi = parseAbi([
  "function setPauseState(bool globalPaused, bool locksPaused, bool releasesPaused, bool refundsPaused, bool refundOnlyMode)",
  "function locksPaused() view returns (bool)",
  "function owner() view returns (address)",
]);
const rpc = (method, params = []) => pq.jsonRpc(rpcUrl, method, params);
const call = async (fn) => decodeFunctionResult({ abi, functionName: fn, data: await rpc("eth_call", [{ to: vault, data: encodeFunctionData({ abi, functionName: fn }) }, "latest"]) });

const owner = await call("owner");
if (getAddress(owner) !== admin.address) fail(`vault ${vault} is owned by ${owner}, admin seed derives ${admin.address}`);
log(`vault ${vault} locksPaused=${await call("locksPaused")} -> setPauseState(global=${state[0]}, locks=${state[1]}, releases=${state[2]}, refunds=${state[3]}, refundOnly=${state[4]})`);
if (!flag("--broadcast")) { log("dry run; add --broadcast"); process.exit(0); }

const nonce = BigInt(await rpc("eth_getTransactionCount", [admin.address, "pending"]));
const gasPrice = BigInt(await rpc("eth_gasPrice"));
const gasTipCap = gasPrice > 1_000_000_000n ? gasPrice : 1_000_000_000n;
const signed = pq.signMinervaPQTxV1({
  chainId, nonce, gasTipCap, gasFeeCap: gasTipCap * 2n, gas: 200_000n, factorySalt: admin.salt, to: vault, value: 0n,
  data: encodeFunctionData({ abi, functionName: "setPauseState", args: state }),
  pqPublicKey: admin.publicKey, pqPrivateKey: admin.privateKey,
});
const hash = await pq.sendRawMinervaPQTxV1(signed.rawTransaction, { rpcUrl });
log(`setPauseState: ${hash}`);
for (let i = 0; i < 100; i++) {
  const receipt = await rpc("eth_getTransactionReceipt", [hash]);
  if (receipt) {
    if (receipt.status !== "0x1") fail(`reverted in block ${Number(receipt.blockNumber)}`);
    log(`mined in block ${Number(receipt.blockNumber)}; locksPaused=${await call("locksPaused")}`);
    process.exit(0);
  }
  await new Promise((d) => setTimeout(d, 3000));
}
fail("no receipt after 300 s");
