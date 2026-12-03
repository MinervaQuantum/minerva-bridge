#!/usr/bin/env node
// Creates ML-DSA-65 guardian keys for MinervaPQGuardianVerifier.
//
//   node scripts/minerva/new-pq-guardian-keys.mjs --count 3 --out ~/.minerva/bridge-pq-guardians.env
//
// Writes MINERVA_GUARDIAN_PQ_SEEDS (comma-separated 32-byte seeds, the only secret) and
// MINERVA_GUARDIAN_PQ_PUBLIC_KEYS to the output file with mode 600, and prints only the public
// keys' hashes. Each seed derives its key pair the same way as a Minerva PQ account, so a guardian
// can later be moved to a hardware signer that reproduces the derivation.
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { keccak256 } = await import(pathToFileURL(resolve(rootDir, "node_modules/viem/_esm/index.js")).href);
const pq = await import(pathToFileURL(resolve(rootDir, "packages/minerva-pq-tx/dist/index.js")).href);

function argValue(flag, fallback) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const count = Number(argValue("--count", "3"));
const out = resolve(argValue("--out", resolve(homedir(), ".minerva/bridge-pq-guardians.env")).replace(/^~(?=$|\/)/, homedir()));
if (!Number.isInteger(count) || count < 1 || count > 16) throw new Error("--count must be 1..16");
if (existsSync(out) && !process.argv.includes("--force")) throw new Error(`${out} exists; pass --force to overwrite`);

const guardians = Array.from({ length: count }, () => {
  const seed = `0x${randomBytes(32).toString("hex")}`;
  const { publicKey } = pq.generateMLDSA65KeyPair(seed);
  return { seed, publicKey, keyHash: keccak256(publicKey) };
});

writeFileSync(
  out,
  [
    "# ML-DSA-65 guardian keys for MinervaPQGuardianVerifier. The seeds are the secret; never commit or print them.",
    `MINERVA_GUARDIAN_PQ_SEEDS=${guardians.map((g) => g.seed).join(",")}`,
    `MINERVA_GUARDIAN_PQ_PUBLIC_KEYS=${guardians.map((g) => g.publicKey).join(",")}`,
    `MINERVA_GUARDIAN_PQ_KEY_HASHES=${guardians.map((g) => g.keyHash).join(",")}`,
    "",
  ].join("\n"),
  { mode: 0o600 },
);
chmodSync(out, 0o600);
process.stdout.write(`${count} ML-DSA-65 guardian keys written to ${out}\n`);
for (const g of guardians) process.stdout.write(`  keyHash ${g.keyHash}\n`);
