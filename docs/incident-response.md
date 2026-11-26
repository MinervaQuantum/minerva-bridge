# Incident Response

## Severity 1

Use for suspected bridge message forgery, guardian threshold bypass, vault over-release, reward accounting theft, or admin compromise.

Immediate actions:

- Pause releases.
- Stop relayer execution.
- Preserve indexer, relayer, and RPC logs.
- Snapshot vault MRV balance, reserved MRV, pending withdrawals, and processed messages.
- Publish user-facing status.

## Severity 2

Use for relayer lag, RPC disagreement, delayed epoch finalization, high utilization, or failed non-critical service.

Immediate actions:

- Increase monitoring.
- Verify finality checkpoints.
- Requeue idempotent jobs.
- Publish status if user transfers are delayed.

## Recovery

Unpause only after contract state, relayer job state, and chain observations agree. Never replay a message without checking registry status.
