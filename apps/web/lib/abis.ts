// Minimal ABIs for the Minerva bridge frontend (read + write surfaces only).

export const erc20Abi = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint8" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

export const depositAdapterAbi = [
  {
    type: "function",
    name: "bridgeToMinerva",
    stateMutability: "nonpayable",
    inputs: [
      { name: "minervaRecipient", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
    outputs: [{ name: "messageHash", type: "bytes32" }],
  },
  {
    type: "function",
    name: "depositsPaused",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "bool" }],
  },
  {
    type: "event",
    name: "MRVBridgeDeposit",
    inputs: [
      { name: "messageHash", type: "bytes32", indexed: true },
      { name: "nonce", type: "uint256", indexed: true },
      { name: "sender", type: "address", indexed: true },
      { name: "minervaRecipient", type: "address", indexed: false },
      { name: "amount", type: "uint256", indexed: false },
      { name: "fee", type: "uint256", indexed: false },
      { name: "sourceChainId", type: "uint256", indexed: false },
      { name: "destinationChainId", type: "uint256", indexed: false },
      { name: "deadline", type: "uint256", indexed: false },
    ],
  },
  {
    // Emitted by the first Sepolia adapter; same layout as MRVBridgeDeposit.
    type: "event",
    name: "SepoliaMRVBridgeDeposit",
    inputs: [
      { name: "messageHash", type: "bytes32", indexed: true },
      { name: "nonce", type: "uint256", indexed: true },
      { name: "sender", type: "address", indexed: true },
      { name: "minervaRecipient", type: "address", indexed: false },
      { name: "amount", type: "uint256", indexed: false },
      { name: "fee", type: "uint256", indexed: false },
      { name: "sourceChainId", type: "uint256", indexed: false },
      { name: "destinationChainId", type: "uint256", indexed: false },
      { name: "deadline", type: "uint256", indexed: false },
    ],
  },
] as const;

export const liquidityVaultAbi = [
  { type: "function", name: "dailyReleased", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "dailyReleaseCap", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "maxSingleRelease", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "availableLiquidity",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "totalVaultMRV",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "ledger",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "lp", type: "uint256" },
      { name: "protocol", type: "uint256" },
      { name: "queuedWithdrawals", type: "uint256" },
      { name: "reserved", type: "uint256" },
      { name: "balance", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "activeLiquidityOf",
    stateMutability: "view",
    inputs: [{ name: "user", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "withdrawalRequests",
    stateMutability: "view",
    inputs: [{ name: "requestId", type: "uint256" }],
    outputs: [
      { name: "owner", type: "address" },
      { name: "shares", type: "uint256" },
      { name: "mrvAmount", type: "uint256" },
      { name: "requestTime", type: "uint256" },
      { name: "unlockTime", type: "uint256" },
      { name: "completed", type: "bool" },
      { name: "cancelled", type: "bool" },
    ],
  },
  {
    type: "function",
    name: "withdrawalCovered",
    stateMutability: "view",
    inputs: [{ name: "requestId", type: "uint256" }],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "requestWithdraw",
    stateMutability: "nonpayable",
    inputs: [{ name: "shares", type: "uint256" }],
    outputs: [{ name: "requestId", type: "uint256" }],
  },
  {
    type: "function",
    name: "completeWithdraw",
    stateMutability: "nonpayable",
    inputs: [{ name: "requestId", type: "uint256" }],
    outputs: [],
  },
  {
    type: "function",
    name: "cancelWithdraw",
    stateMutability: "nonpayable",
    inputs: [{ name: "requestId", type: "uint256" }],
    outputs: [],
  },
] as const;

/** TimeWeightedETHRewardDistributor: share-seconds per epoch, preview equals claim. */
export const rewardDistributorAbi = [
  { type: "function", name: "currentEpoch", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "distributableOf",
    stateMutability: "view",
    inputs: [{ name: "epochId", type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "pendingRewards",
    stateMutability: "view",
    inputs: [{ name: "user", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "rewardSharesOf",
    stateMutability: "view",
    inputs: [{ name: "user", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  { type: "function", name: "claim", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "settle", stateMutability: "nonpayable", inputs: [], outputs: [] },
] as const;

export const nativeBridgeVaultAbi = [
  { type: "function", name: "dailyReleased", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "dailyTransferCap", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "maxSingleTransfer", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "minBridgeAmount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "bridgeFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "event",
    name: "NativeMRVLocked",
    inputs: [
      { name: "messageHash", type: "bytes32", indexed: true },
      { name: "nonce", type: "uint256", indexed: true },
      { name: "sender", type: "address", indexed: true },
      { name: "remoteRecipient", type: "address", indexed: false },
      { name: "amount", type: "uint256", indexed: false },
      { name: "fee", type: "uint256", indexed: false },
      { name: "sourceChainId", type: "uint256", indexed: false },
      { name: "destinationChainId", type: "uint256", indexed: false },
      { name: "deadline", type: "uint256", indexed: false },
    ],
  },
  {
    type: "function",
    name: "lockNativeMRV",
    stateMutability: "payable",
    inputs: [
      { name: "remoteRecipient", type: "address" },
      { name: "deadline", type: "uint256" },
    ],
    outputs: [{ name: "messageHash", type: "bytes32" }],
  },
  {
    type: "function",
    name: "lockNativeMRVTo",
    stateMutability: "payable",
    inputs: [
      { name: "destinationChainId", type: "uint256" },
      { name: "remoteRecipient", type: "address" },
      { name: "deadline", type: "uint256" },
    ],
    outputs: [{ name: "messageHash", type: "bytes32" }],
  },
  {
    type: "function",
    name: "remoteChainIds",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256[]" }],
  },
  {
    type: "function",
    name: "remoteAssets",
    stateMutability: "view",
    inputs: [{ name: "chainId", type: "uint256" }],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "ledger",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "lpInventory", type: "uint256" },
      { name: "protocolInventory", type: "uint256" },
      { name: "escrow", type: "uint256" },
      { name: "balance", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "cancelHashFor",
    stateMutability: "view",
    inputs: [{ name: "messageHash", type: "bytes32" }],
    outputs: [{ type: "bytes32" }],
  },
  {
    type: "function",
    name: "cancelOutbound",
    stateMutability: "nonpayable",
    inputs: [
      { name: "messageHash", type: "bytes32" },
      { name: "guardianAttestations", type: "bytes[]" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "refundLockedMRV",
    stateMutability: "nonpayable",
    inputs: [{ name: "messageHash", type: "bytes32" }],
    outputs: [],
  },
] as const;

/** Guardian set getters shared by BridgeGuardianManager (remote) and MinervaBridgeGuardianVerifier (Minerva). */
export const guardianSetAbi = [
  { type: "function", name: "threshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "guardianCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

/** The LP surface of MRVBridgeLiquidityVault (Robinhood Chain): deposits, withdrawals, share accounting. */
export const lpVaultAbi = [
  { type: "function", name: "deposit", stateMutability: "nonpayable", inputs: [{ name: "amount", type: "uint256" }], outputs: [] },
  { type: "function", name: "requestWithdraw", stateMutability: "nonpayable", inputs: [{ name: "shares", type: "uint256" }], outputs: [{ name: "requestId", type: "uint256" }] },
  { type: "function", name: "completeWithdraw", stateMutability: "nonpayable", inputs: [{ name: "requestId", type: "uint256" }], outputs: [] },
  { type: "function", name: "cancelWithdraw", stateMutability: "nonpayable", inputs: [{ name: "requestId", type: "uint256" }], outputs: [] },
  { type: "function", name: "ledger", stateMutability: "view", inputs: [], outputs: [{ name: "lp", type: "uint256" }, { name: "protocol", type: "uint256" }, { name: "queuedWithdrawals", type: "uint256" }, { name: "reserved", type: "uint256" }, { name: "balance", type: "uint256" }] },
  { type: "function", name: "availableLiquidity", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "totalShares", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "lpInventory", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "sharesOf", stateMutability: "view", inputs: [{ name: "user", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "pendingWithdrawalSharesOf", stateMutability: "view", inputs: [{ name: "user", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "minDepositAmount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "withdrawalCooldown", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "depositsPaused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "withdrawalsPaused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  {
    type: "function",
    name: "withdrawalRequests",
    stateMutability: "view",
    inputs: [{ name: "requestId", type: "uint256" }],
    outputs: [
      { name: "owner", type: "address" },
      { name: "shares", type: "uint256" },
      { name: "mrvAmount", type: "uint256" },
      { name: "requestTime", type: "uint256" },
      { name: "unlockTime", type: "uint256" },
      { name: "completed", type: "bool" },
      { name: "cancelled", type: "bool" },
    ],
  },
  {
    type: "event",
    name: "WithdrawalRequested",
    inputs: [
      { name: "user", type: "address", indexed: true },
      { name: "requestId", type: "uint256", indexed: true },
      { name: "shares", type: "uint256", indexed: false },
      { name: "mrvAmount", type: "uint256", indexed: false },
      { name: "unlockTime", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "InventoryReplenished",
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "lpAmount", type: "uint256", indexed: false },
      { name: "protocolAmount", type: "uint256", indexed: false },
    ],
  },
] as const;
