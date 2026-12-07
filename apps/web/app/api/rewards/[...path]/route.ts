/**
 * Public read-only window onto the fee-share service (services/lp-fee-share), which only listens on
 * the host's internal network: /api/rewards/stats, /api/rewards/lp/<address>,
 * /api/rewards/referrals/<address>, /api/rewards/health. Used by /stats, /refer and the wallet.
 */
export const dynamic = "force-dynamic";

const UPSTREAM = (process.env.BRIDGE_REWARDS_INTERNAL_URL?.trim() || "http://127.0.0.1:18704").replace(/\/$/, "");
const ALLOWED = /^(stats|health|lp\/0x[0-9a-fA-F]{40}|referrals\/0x[0-9a-fA-F]{40})$/;
const HEADERS = { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "public, max-age=30" };

export async function GET(_request: Request, context: { params: Promise<{ path: string[] }> }) {
  const path = (await context.params).path.join("/");
  if (!ALLOWED.test(path)) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: HEADERS });
  try {
    const upstream = await fetch(`${UPSTREAM}/${path}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    return new Response(await upstream.text(), { status: upstream.status, headers: HEADERS });
  } catch {
    return new Response(JSON.stringify({ error: "the fee-share service is unreachable" }), { status: 502, headers: HEADERS });
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: { ...HEADERS, "access-control-allow-methods": "GET, OPTIONS" } });
}
