import { TopNav } from "@/components/TopNav";
import { BridgeCard } from "@/components/BridgeCard";
import { StatsRow } from "@/components/StatsRow";

/** The Minerva bridge page: nav + hero + card + stats. */
export function BridgeExperience() {
  return (
    <div className="mv-page">
      <TopNav />
      <main className="mv-main" id="top">
        <div className="mv-herofx" aria-hidden />
        <section className="mv-hero">
          <h1>
            Bridge <span className="dim">Freely</span>
          </h1>
          <p>Move MRV across Ethereum Sepolia and the Minerva testnet — no wrapped MRV.</p>
        </section>
        <BridgeCard />
        <StatsRow />
      </main>
      <footer className="mv-foot">
        Minerva Bridge · Sepolia MRV ↔ Minerva native MRV · liquidity-backed
      </footer>
    </div>
  );
}
