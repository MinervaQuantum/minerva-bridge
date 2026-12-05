// Recipient guard: refuses bridge recipients that can never spend what they receive.
//
// Minerva accepts only post-quantum (type 0x4D, ML-DSA) transactions, and a Minerva account's
// address is a CREATE2 address derived from its post-quantum key. So an address that belongs to
// an ECDSA wallet (Rabby, MetaMask) or to a contract on Robinhood Chain can never move native MRV
// on Minerva, and a Minerva account address has no ECDSA key that could move ERC-20 MRV on
// Robinhood Chain. On 5 December 2026 a deposit named the MRV token contract as its Minerva
// recipient and 37.886 MRV became unspendable; this guard exists so that cannot happen again.

export type Direction = "toMinerva" | "toRemote";

/** On-chain facts about the recipient, read from both chains. undefined = could not be read. */
export interface RecipientFacts {
  remoteHasCode?: boolean;
  remoteNonce?: bigint;
  minervaHasCode?: boolean;
  minervaNonce?: bigint;
  /** minerva_getAccountControl reports a control record (a deployed Minerva account). */
  minervaControlRecord?: boolean;
}

export type RecipientVerdict =
  | { status: "ok"; reason?: string }
  | { status: "block"; reason: string }
  | { status: "confirm"; reason: string; confirmLabel: string };

export interface RecipientContext {
  direction: Direction;
  recipient: string;
  remoteName: string;
  /** Connected Minerva Wallet account, if any. */
  minervaAddress?: string | null;
  /** Connected wallet on the remote chain (Rabby, MetaMask...), if any. */
  remoteAddress?: string | null;
  /** Bridge, token and system contract addresses on either chain. */
  knownContracts: readonly string[];
}

const same = (a?: string | null, b?: string | null) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/** Minerva system contracts and precompiles: 0x…0201 to 0x…0303 and the 0x…4D00 range. */
function isMinervaSystemAddress(address: string): boolean {
  const a = address.toLowerCase();
  if (!/^0x0{36}[0-9a-f]{4}$/.test(a)) return false;
  const low = parseInt(a.slice(-4), 16);
  return (low >= 0x0100 && low <= 0x03ff) || (low >= 0x4d00 && low <= 0x4dff);
}

export function classifyRecipient(ctx: RecipientContext, facts: RecipientFacts): RecipientVerdict {
  const { direction, recipient, remoteName } = ctx;
  const known = ctx.knownContracts.some((c) => same(c, recipient)) || isMinervaSystemAddress(recipient) || /^0x0{40}$/i.test(recipient);
  const minervaAccount = facts.minervaControlRecord === true || (facts.minervaNonce !== undefined && facts.minervaNonce > 0n);

  if (direction === "toMinerva") {
    if (same(recipient, ctx.minervaAddress)) return { status: "ok" };
    if (known) {
      return { status: "block", reason: "That is a contract address, not a Minerva account. MRV released there could never be spent." };
    }
    if (same(recipient, ctx.remoteAddress)) {
      return {
        status: "block",
        reason: `That is your ${remoteName} wallet. Its key signs with ECDSA, which Minerva does not accept, so it could never spend MRV on Minerva. Receive with a Minerva Wallet address.`,
      };
    }
    if (facts.remoteHasCode) {
      return { status: "block", reason: `That address is a contract on ${remoteName}. Nobody controls it on Minerva, so MRV released there would be lost.` };
    }
    if (facts.remoteNonce !== undefined && facts.remoteNonce > 0n) {
      return {
        status: "block",
        reason: `That address has sent transactions on ${remoteName}, so it belongs to an ECDSA wallet. Minerva does not accept ECDSA, so it could never spend MRV there. Receive with a Minerva Wallet address.`,
      };
    }
    if (minervaAccount) return { status: "ok", reason: "A Minerva account." };
    if (facts.minervaHasCode) {
      return {
        status: "confirm",
        reason: "That address is a contract on Minerva, not a wallet account.",
        confirmLabel: "I know this contract can receive and hold native MRV",
      };
    }
    return {
      status: "confirm",
      reason: "Only an address created in Minerva Wallet can spend on Minerva. A MetaMask or Rabby address would lose the MRV.",
      confirmLabel: "This address was created in Minerva Wallet",
    };
  }

  // Minerva -> remote chain
  if (same(recipient, ctx.remoteAddress)) return { status: "ok" };
  if (same(recipient, ctx.minervaAddress)) {
    return {
      status: "block",
      reason: `That is your Minerva address. On ${remoteName} no key controls it, so the ERC-20 MRV would be lost. Use your ${remoteName} wallet address.`,
    };
  }
  if (known) {
    return { status: "block", reason: `That is a bridge, token or system contract address. ERC-20 MRV sent there could not be recovered.` };
  }
  if (minervaAccount) {
    return {
      status: "block",
      reason: `That address is a Minerva account. On ${remoteName} no key controls it, so the ERC-20 MRV would be lost. Use a ${remoteName} wallet address.`,
    };
  }
  if (facts.remoteNonce !== undefined && facts.remoteNonce > 0n) return { status: "ok", reason: `An active ${remoteName} wallet.` };
  if (facts.remoteHasCode) {
    return {
      status: "confirm",
      reason: `That address is a contract on ${remoteName}.`,
      confirmLabel: "I know this contract can receive and hold ERC-20 MRV",
    };
  }
  return {
    status: "confirm",
    reason: `That address has no history on ${remoteName}.`,
    confirmLabel: `I control this address on ${remoteName} with a wallet such as MetaMask or Rabby`,
  };
}
