# Admin Runbook

Production bridge admin must not be secured by a single EOA. Minerva-side bridge admin is a Minerva PQ/control address from genesis; Sepolia admin should use multisig/timelock until PQ governance can control it.

## Required Admin Controls

- Multisig ownership for initial deployment.
- Timelock for guardian, fee, cap, and upgrade changes.
- Separate roles for pausing, caps, fee routing, guardian management, relayers, epoch management, and treasury.
- Public record of guardian set and threshold.

## Emergency Actions

- Pause deposits if the Ethereum MRV token behaves unexpectedly.
- Pause withdrawals only for severe accounting or token-transfer incidents.
- Pause releases if guardian, relayer, or message validation is suspected compromised.
- Keep reward claims available unless the reward distributor itself is affected.

## Quantum-Ready Roadmap

Move remaining Sepolia privileged roles from multisig/timelock toward Minerva Smart Accounts, Control Keys, and hybrid/PQ-ready governance as those systems mature.
