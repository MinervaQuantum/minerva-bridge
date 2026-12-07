import { redirect } from "next/navigation";

// The ETH epoch rewards are not funded; LPs are paid through the fee share on /liquidity.
export default function RewardsPage() {
  redirect("/liquidity");
}
