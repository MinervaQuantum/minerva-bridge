import fs from "node:fs";
import path from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { BridgeMessageRecord, RelayerStore, ScannerCursor } from "./index.js";

export interface SerializedRelayerStore {
  messages: BridgeMessageRecord[];
  chainHeads: Array<[number, { latestBlock: number; finalizedBlock: number }]>;
  scannerCursors: Array<[string, ScannerCursor]>;
}

export function serializeRelayerStore(store: RelayerStore): SerializedRelayerStore {
  return {
    messages: Array.from(store.messages.values()),
    chainHeads: Array.from(store.chainHeads.entries()),
    scannerCursors: Array.from(store.scannerCursors.entries()),
  };
}

export function hydrateRelayerStore(store: RelayerStore, serialized: SerializedRelayerStore): RelayerStore {
  store.messages.clear();
  store.chainHeads.clear();
  store.scannerCursors.clear();
  for (const message of serialized.messages ?? []) store.messages.set(message.messageHash, message);
  for (const [chainId, head] of serialized.chainHeads ?? []) store.chainHeads.set(Number(chainId), head);
  for (const [key, cursor] of serialized.scannerCursors ?? []) store.scannerCursors.set(key, cursor);
  return store;
}

export function loadRelayerStore(filePath: string, store: RelayerStore): RelayerStore {
  if (!fs.existsSync(filePath)) return store;
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as SerializedRelayerStore;
  return hydrateRelayerStore(store, parsed);
}

export function saveRelayerStore(filePath: string, store: RelayerStore): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(serializeRelayerStore(store), null, 2)}\n`);
  fs.renameSync(tmpPath, filePath);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// Every file in infra/postgres, in name order. The files are idempotent (IF NOT EXISTS,
// DROP ... IF EXISTS before ADD), so re-running them on each connection is safe.
const migrationsDir = resolve(repoRoot, "infra/postgres");

function stateBackend(): "json" | "postgres" {
  return process.env.RELAYER_STATE_BACKEND === "postgres" ? "postgres" : "json";
}

function databaseUrl(): string {
  const value = process.env.RELAYER_DB_URL ?? process.env.DATABASE_URL;
  if (!value) throw new Error("RELAYER_DB_URL or DATABASE_URL is required for Postgres relayer state");
  return value;
}

async function withPgClient<T>(callback: (client: pg.Client) => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 12; attempt++) {
    const client = new pg.Client({ connectionString: databaseUrl() });
    let connected = false;
    try {
      await client.connect();
      connected = true;
      await runMigrations(client);
      return await callback(client);
    } catch (error) {
      lastError = error;
      if (attempt === 12) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    } finally {
      if (connected) await client.end().catch(() => undefined);
    }
  }
  throw lastError;
}

async function runMigrations(client: pg.Client): Promise<void> {
  if (!fs.existsSync(migrationsDir)) return;
  const files = fs
    .readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const file of files) {
    // Comments go first: a `;` inside one must not split a statement.
    const statements = fs
      .readFileSync(resolve(migrationsDir, file), "utf8")
      .replace(/^\s*--.*$/gm, "")
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    for (const statement of statements) {
      await client.query(statement);
    }
  }
}

function rowToMessage(row: Record<string, unknown>): BridgeMessageRecord {
  return {
    messageHash: String(row.message_hash),
    direction: row.direction as BridgeMessageRecord["direction"],
    sourceChainId: Number(row.source_chain_id),
    destinationChainId: Number(row.destination_chain_id),
    sourceTxHash: String(row.source_tx_hash),
    encodedSourceTxHash: String(row.encoded_source_tx_hash),
    sourceBlockHash: row.source_block_hash ? String(row.source_block_hash) : undefined,
    sourceBlockNumber: Number(row.source_block_number),
    sourceLogIndex: row.source_log_index === null || row.source_log_index === undefined ? undefined : Number(row.source_log_index),
    sourceFinalized: Boolean(row.source_finalized),
    sourceFullyFinal: row.source_fully_final === null || row.source_fully_final === undefined ? undefined : Boolean(row.source_fully_final),
    lane: row.lane === "fast" || row.lane === "final" ? row.lane : undefined,
    sender: String(row.sender),
    recipient: String(row.recipient),
    amount: String(row.amount),
    fee: String(row.fee),
    nonce: String(row.nonce),
    deadline: Number(row.deadline),
    status: row.status as BridgeMessageRecord["status"],
    attempts: Number(row.attempts),
    destinationTxHash: row.destination_tx_hash ? String(row.destination_tx_hash) : undefined,
    sourceConfirmTxHash: row.source_confirm_tx_hash ? String(row.source_confirm_tx_hash) : undefined,
    expiryTxHash: row.expiry_tx_hash ? String(row.expiry_tx_hash) : undefined,
    cancelTxHash: row.cancel_tx_hash ? String(row.cancel_tx_hash) : undefined,
    error: row.error ? String(row.error) : undefined,
    firstObservedAt: new Date(String(row.first_observed_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

export async function loadRelayerStoreFromPostgres(store: RelayerStore): Promise<RelayerStore> {
  return withPgClient(async (client) => {
    store.messages.clear();
    store.chainHeads.clear();
    store.scannerCursors.clear();

    const messages = await client.query("SELECT * FROM bridge_messages ORDER BY first_observed_at ASC");
    const heads = await client.query("SELECT * FROM bridge_chain_heads");
    const cursors = await client.query("SELECT * FROM bridge_scanner_cursors");

    for (const row of messages.rows) {
      const message = rowToMessage(row);
      store.messages.set(message.messageHash, message);
    }
    for (const row of heads.rows) {
      store.chainHeads.set(Number(row.chain_id), {
        latestBlock: Number(row.latest_block),
        finalizedBlock: Number(row.finalized_block),
      });
    }
    for (const row of cursors.rows) {
      store.scannerCursors.set(String(row.cursor_key), {
        chainId: Number(row.chain_id),
        address: String(row.contract_address),
        lastScannedBlock: Number(row.last_scanned_block),
      });
    }
    return store;
  });
}

export async function saveRelayerStoreToPostgres(store: RelayerStore): Promise<void> {
  await withPgClient(async (client) => {
    await client.query("BEGIN");
    try {
      for (const message of store.messages.values()) {
        await client.query(
          `INSERT INTO bridge_messages (
            message_hash, direction, source_chain_id, destination_chain_id, source_tx_hash,
            encoded_source_tx_hash, source_block_hash, source_block_number, source_log_index,
            source_finalized, sender, recipient, amount, fee, nonce, deadline, status, attempts,
            destination_tx_hash, error, first_observed_at, updated_at,
            source_confirm_tx_hash, expiry_tx_hash, cancel_tx_hash, lane, source_fully_final
          ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27
          )
          ON CONFLICT (message_hash) DO UPDATE SET
            direction = EXCLUDED.direction,
            source_chain_id = EXCLUDED.source_chain_id,
            destination_chain_id = EXCLUDED.destination_chain_id,
            source_tx_hash = EXCLUDED.source_tx_hash,
            encoded_source_tx_hash = EXCLUDED.encoded_source_tx_hash,
            source_block_hash = EXCLUDED.source_block_hash,
            source_block_number = EXCLUDED.source_block_number,
            source_log_index = EXCLUDED.source_log_index,
            source_finalized = EXCLUDED.source_finalized,
            sender = EXCLUDED.sender,
            recipient = EXCLUDED.recipient,
            amount = EXCLUDED.amount,
            fee = EXCLUDED.fee,
            nonce = EXCLUDED.nonce,
            deadline = EXCLUDED.deadline,
            status = EXCLUDED.status,
            attempts = EXCLUDED.attempts,
            destination_tx_hash = EXCLUDED.destination_tx_hash,
            error = EXCLUDED.error,
            updated_at = EXCLUDED.updated_at,
            source_confirm_tx_hash = EXCLUDED.source_confirm_tx_hash,
            expiry_tx_hash = EXCLUDED.expiry_tx_hash,
            cancel_tx_hash = EXCLUDED.cancel_tx_hash,
            lane = EXCLUDED.lane,
            source_fully_final = EXCLUDED.source_fully_final`,
          [
            message.messageHash,
            message.direction,
            message.sourceChainId,
            message.destinationChainId,
            message.sourceTxHash,
            message.encodedSourceTxHash,
            message.sourceBlockHash ?? null,
            message.sourceBlockNumber,
            message.sourceLogIndex ?? null,
            message.sourceFinalized,
            message.sender,
            message.recipient,
            message.amount,
            message.fee,
            message.nonce,
            message.deadline,
            message.status,
            message.attempts,
            message.destinationTxHash ?? null,
            message.error ?? null,
            message.firstObservedAt,
            message.updatedAt,
            message.sourceConfirmTxHash ?? null,
            message.expiryTxHash ?? null,
            message.cancelTxHash ?? null,
            message.lane ?? null,
            message.sourceFullyFinal ?? null,
          ],
        );
      }

      for (const [chainId, head] of store.chainHeads.entries()) {
        await client.query(
          `INSERT INTO bridge_chain_heads (chain_id, latest_block, finalized_block, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (chain_id) DO UPDATE SET
             latest_block = EXCLUDED.latest_block,
             finalized_block = EXCLUDED.finalized_block,
             updated_at = now()`,
          [chainId, head.latestBlock, head.finalizedBlock],
        );
      }

      for (const [cursorKey, cursor] of store.scannerCursors.entries()) {
        const [chainId, address, eventName] = cursorKey.split(":");
        await client.query(
          `INSERT INTO bridge_scanner_cursors (
            cursor_key, chain_id, contract_address, event_name, last_scanned_block, updated_at
          ) VALUES ($1, $2, $3, $4, $5, now())
          ON CONFLICT (cursor_key) DO UPDATE SET
            chain_id = EXCLUDED.chain_id,
            contract_address = EXCLUDED.contract_address,
            event_name = EXCLUDED.event_name,
            last_scanned_block = EXCLUDED.last_scanned_block,
            updated_at = now()`,
          [cursorKey, Number(chainId), address, eventName, cursor.lastScannedBlock],
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

export async function loadConfiguredRelayerStore(filePath: string, store: RelayerStore): Promise<RelayerStore> {
  return stateBackend() === "postgres" ? loadRelayerStoreFromPostgres(store) : loadRelayerStore(filePath, store);
}

export async function saveConfiguredRelayerStore(filePath: string, store: RelayerStore): Promise<void> {
  if (stateBackend() === "postgres") await saveRelayerStoreToPostgres(store);
  else saveRelayerStore(filePath, store);
}
