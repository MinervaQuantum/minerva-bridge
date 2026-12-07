"use client";

import { useState } from "react";
import { toMrv, truncate } from "@/lib/format";
import { deriveTracker, formatEta, type LiveTransfer, type StoredTransfer } from "@/lib/transfers";
import { LIVE_FAST_LANE, LIVE_MINERVA, LIVE_REMOTE } from "@/lib/deployments";

function StepMark({ state }: { state: "done" | "active" | "todo" | "failed" }) {
  if (state === "done") {
    return (
      <span className="br-step-mark done">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2.5 6.5 L5 9 L9.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className="br-step-mark active">
        <span />
      </span>
    );
  }
  if (state === "failed") {
    return (
      <span className="br-step-mark failed">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M3 3 L9 9 M9 3 L3 9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </span>
    );
  }
  return <span className="br-step-mark todo" />;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="br-btn ghost"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard blocked: the value is visible in the UI */
        }
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

/**
 * Live view of one transfer. `embedded` renders the compact form used inside the history drawer;
 * the default is the panel on /transfers.
 */
export function TransferTracker({ transfer, live, embedded = false }: { transfer: StoredTransfer; live: LiveTransfer; embedded?: boolean }) {
  const view = deriveTracker(transfer, live);
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH?.replace(/\/$/, "") ?? "";
  const trackingLink = typeof window !== "undefined" ? `${window.location.origin}${basePath}/transfers/#${transfer.messageHash ?? transfer.sourceTxHash}` : "";
  const heading = view.phase === "settled" ? "Transfer complete" : view.phase === "failed" ? "Transfer did not complete" : "Transfer in progress";

  return (
    <section aria-labelledby="tracker-heading" className={embedded ? "bx-live" : "br-panel br-stack-20"}>
      {embedded ? (
        <div className="bx-live-head">
          <div>
            <span className="br-label" id="tracker-heading">
              {transfer.sourceChainName} → {transfer.destinationChainName}
            </span>
            <span className="mono br-big">
              {toMrv(transfer.amountInWei)} MRV <span className="dim br-mid">→ {toMrv(transfer.amountOutWei)}</span>
            </span>
            {view.etaSeconds !== null && view.phase !== "settled" ? <span className="br-step-detail">about {formatEta(view.etaSeconds)} left</span> : null}
          </div>
          <span className={`br-pill ${view.tone}`}>{view.statusLabel}</span>
        </div>
      ) : (
        <>
          <div className="br-row-between">
            <h2 id="tracker-heading" className="br-h2">
              {heading}
            </h2>
            <span className={`br-pill ${view.tone}`}>{view.statusLabel}</span>
          </div>

          <div className="br-summary">
            <div>
              <span className="br-label">
                {transfer.sourceChainName} → {transfer.destinationChainName}
              </span>
              <span className="mono br-big">
                {toMrv(transfer.amountInWei)} MRV <span className="dim br-mid">→ {toMrv(transfer.amountOutWei)} MRV</span>
              </span>
            </div>
            {view.etaSeconds !== null && view.phase !== "settled" ? (
              <div className="br-right">
                <span className="br-label">Estimated arrival</span>
                <span className="mono br-big">{formatEta(view.etaSeconds)}</span>
              </div>
            ) : null}
          </div>
        </>
      )}

      {view.failure ? <p className="br-note bad">{view.failure}</p> : null}

      <ol className="br-steps">
        {view.steps.map((step, index) => (
          <li key={step.key} className="br-step">
            <div className="br-step-rail">
              <StepMark state={step.state} />
              {index < view.steps.length - 1 ? <span className={`br-step-line ${step.state === "done" ? "done" : ""}`} /> : null}
            </div>
            <div className="br-step-body">
              <span className={`br-step-title ${step.state === "todo" ? "dim" : ""}`}>{step.label}</span>
              <span className="br-step-detail">
                {step.detail}
                {step.txHash ? (
                  <>
                    {" · "}
                    {step.txUrl ? (
                      <a href={step.txUrl} className="mono" target="_blank" rel="noreferrer noopener">
                        {truncate(step.txHash, 8, 6)}
                      </a>
                    ) : (
                      <span className="mono">{truncate(step.txHash, 8, 6)}</span>
                    )}
                  </>
                ) : null}
              </span>
              {step.key === "finality" && step.state === "active" && view.progress ? (
                <div className="br-progress-wrap">
                  <div
                    className="br-progress"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(view.progress.pct * 100)}
                    aria-label="Finality progress"
                  >
                    <div style={{ width: `${Math.max(2, Math.round(view.progress.pct * 100))}%` }} />
                  </div>
                  <div className="br-progress-legend mono">
                    <span>
                      {transfer.finality.kind === "finalized-tag" ? "finalized" : "latest"}{" "}
                      {view.progress.finalized === null ? "…" : view.progress.finalized.toLocaleString("en-US")}
                    </span>
                    <span>
                      {transfer.finality.kind === "finalized-tag" ? "source" : "target"}{" "}
                      {view.progress.target === null ? "…" : view.progress.target.toLocaleString("en-US")}
                    </span>
                  </div>
                </div>
              ) : null}
            </div>
          </li>
        ))}
      </ol>

      <div className="br-actions">
        {trackingLink ? <CopyButton value={trackingLink} label="Copy tracking link" /> : null}
        {transfer.messageHash ? <CopyButton value={transfer.messageHash} label={`Message hash ${truncate(transfer.messageHash, 6, 4)}`} /> : null}
        {!live.relayerReachable ? <span className="br-step-detail">Can&apos;t reach the relayer right now, so this status may be behind.</span> : null}
      </div>
    </section>
  );
}

export function EmptyTracker() {
  return (
    <section aria-labelledby="tracker-empty-heading" className="br-panel br-stack-20">
      <h2 id="tracker-empty-heading" className="br-h2">
        What happens after you send
      </h2>
      <ol className="br-steps">
        {[
          ["You send", "One transaction. The bridge holds your MRV until the other side pays out."],
          [
            "The block is confirmed",
            `${BigInt(LIVE_FAST_LANE.maxAmountWei) > 0n ? `Up to ${toMrv(BigInt(LIVE_FAST_LANE.maxAmountWei))} MRV${LIVE_FAST_LANE.minervaConfirmations < LIVE_MINERVA.confirmations ? "" : ` to Minerva`} goes through in about ${LIVE_FAST_LANE.estimateSeconds} seconds. Larger amounts wait` : "Transfers wait"} until the block is final: about ${Math.round(LIVE_REMOTE.expectedFinalitySeconds / 60)} minutes on ${LIVE_REMOTE.name}, about ${Math.max(1, Math.round((LIVE_MINERVA.confirmations * LIVE_MINERVA.blockTimeSeconds) / 60))} minutes on Minerva.`,
          ],
          ["Guardians sign", `${LIVE_MINERVA.threshold} of ${LIVE_MINERVA.guardians} guardians approve the payout.`],
          ["You're paid", `The bridge pays you from the MRV it holds on the other chain, minus the 0.3% fee.`],
          ["Done", "If a transfer can't complete, the guardians cancel it and you get your MRV back."],
        ].map(([label, detail], index, all) => (
          <li key={label} className="br-step">
            <div className="br-step-rail">
              <span className="br-step-mark todo" />
              {index < all.length - 1 ? <span className="br-step-line" /> : null}
            </div>
            <div className="br-step-body">
              <span className="br-step-title">{label}</span>
              <span className="br-step-detail">{detail}</span>
            </div>
          </li>
        ))}
      </ol>
      <p className="br-step-detail">Your transfers show up here while they run.</p>
    </section>
  );
}
