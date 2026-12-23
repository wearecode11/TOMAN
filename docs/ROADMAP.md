# TOMAN implementation roadmap

This roadmap is the delivery order for the proposed TOMAN system. A phase is complete only when code, tests, documentation, and review evidence exist.

| Phase | Scope | Exit criteria |
| --- | --- | --- |
| 1 | Core reserve-backed token, issuance, redemption, dual-chamber governance | Existing core tests pass; trust boundaries and deployment wiring reviewed |
| 2 | Emergency council, narrowly scoped pause/freeze, appeals | Role separation, delay/limits, recovery and appeal tests |
| 3 | Oracle network foundation | Versioned claim schemas, adapter SDK, consent policy, mock providers, signature verification |
| 4 | Identity and government-provider adapters | Official access path confirmed; consent, privacy, expiry, revocation, and source validation tested |
| 5 | Banking and credit adapters | Explicit scoped consent, authorized provider access, encrypted evidence, no public raw data |
| 6 | Business, tax, license, and sector credentials | Provider-specific authorization and adapter conformance tests |
| 7 | TradeFactory and isolated TOMAN escrow | Per-trade accounting invariants, safe funding/release/refund, no admin withdrawal |
| 8 | Multi-party agreements and milestones | EIP-712/versioned agreement approvals, nonce/replay protection, milestone invariants |
| 9 | Delivery, disputes, and adjudication | Multi-source evidence, dispute isolation, explicit resolution policy |
| 10 | Merchant APIs and dashboards | Authenticated API, audit trail, consent UI, merchant and holder views |
| 11 | Cross-chain messaging | Canonical supply model, audited bridge, replay protection, rate limits, pause/recovery tests |
| 12 | Independent audit, legal review, testnet and controlled launch | All critical findings resolved; operational and legal gates documented |

## Fixed architectural decisions

- DotOne is the intended canonical chain; no live chain ID or RPC is assumed until verified.
- TOMAN is the governance voting asset; Token Chamber and one-verified-human-one-vote Holder Assembly both approve governance proposals.
- Multi-oracle, provider-independent adapters are mandatory for the verification network.
- Privacy-minimal on-chain data; sensitive source data remains encrypted off-chain.
- Bank and credit queries require explicit, purpose-bound, time-limited consent and authorized access.
- TradeFactory creates isolated escrow instances; administrators cannot arbitrarily withdraw or redirect trade funds.
- Cross-chain issuance remains disabled until a real bridge and canonical supply controls are audited.
- No deployment with real funds until legal permissions, reserve custody, redemption operations, security audit, and network configuration are verified.

## Current implementation snapshot

The development branch contains the Solidity oracle registry, consent registry, and attestation verifier, plus a provider-neutral TypeScript gateway core under `oracle-gateway/`. It now includes concrete viem EIP-712 hashing, scope/evidence hashing, claim-specific signer selection, a verifier-backed nonce source, and a client that checks the on-chain digest before submitting `verifyAndStore`. Gateway CI runs Node tests and TypeScript type-check. Phase 3 is still partial: durable nonce reservations, consent/policy/idempotency/audit services, KMS/HSM signing, authenticated transport, encrypted evidence backend, a local-chain end-to-end test, and authorized provider adapters remain outstanding.

## Completion reporting

For each phase, report: changed files, contract/service interfaces, test commands and results, unresolved risks, deployment status, and whether any external provider is actually connected. Never describe a mock adapter or a planned integration as a live connection.
