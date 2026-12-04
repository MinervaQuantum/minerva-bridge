import type { NextConfig } from "next";

// Hosted under a path prefix (https://<network host>/bridge) until the bridge subdomain
// exists; NEXT_PUBLIC_BASE_PATH is empty for a root deployment.
const basePath = process.env.NEXT_PUBLIC_BASE_PATH?.trim().replace(/\/$/, "") || "";

// The relayer's fast-lane settings come from the shared bridge env file; expose them to the
// browser so the quote is right even while the indexer is unreachable.
const publicEnv: Record<string, string> = {};
for (const [from, to] of [
  ["BRIDGE_FAST_LANE_MAX_MRV_WEI", "NEXT_PUBLIC_BRIDGE_FAST_LANE_MAX_MRV_WEI"],
  ["BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS", "NEXT_PUBLIC_BRIDGE_FAST_LANE_MINERVA_CONFIRMATIONS"],
  ["BRIDGE_FAST_LANE_REMOTE_CONFIRMATIONS", "NEXT_PUBLIC_BRIDGE_FAST_LANE_REMOTE_CONFIRMATIONS"],
  ["MINERVA_CONFIRMATIONS", "NEXT_PUBLIC_MINERVA_CONFIRMATIONS"],
  ["BRIDGE_NETWORK", "NEXT_PUBLIC_BRIDGE_NETWORK"],
] as const) {
  const value = process.env[to]?.trim() || process.env[from]?.trim();
  if (value) publicEnv[to] = value;
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  basePath: basePath || undefined,
  env: publicEnv,
};

export default nextConfig;
