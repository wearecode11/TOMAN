# TOMAN architecture

## Contract map

| Contract | Responsibility |
| --- | --- |
| `TomanToken` | TOMAN ERC-20, Permit, token voting checkpoints, holder burn, pause/unpause |
| `ReserveRegistry` | Per-asset IRR/USDT/DAI/DOTO quantities; oracle valuation, haircuts, caps, concentration and aggregate issuance backing |
| `IssuanceController` | Single-use, reserve-capped mint requests |
| `RedemptionController` | Escrow, cancel/reject and payout-confirmed burn |
| `IdentityRegistry` | One active identity commitment mapped to one wallet |
| `HolderAssembly` | One checkpointed vote per verified identity, delegation and signed delegation |
| `CoalitionManager` | Opt-in member groups and representative selection |
| `DualChamberGovernor` | Independent token and human chamber voting; requires both to approve |
| `TomanTimelock` | At least 72 hours between scheduling and execution |
| `TradeFactory` | Verifies seller acceptance and creates unique, isolated TOMAN-only escrow clones; Timelock controls new-trade pause |
| `TradeEscrow` | One trade per clone: exact funding, milestones, 24-hour challenge windows, dispute resolution, refunds and pull claims |

## Dual chamber voting

- Token Chamber weight comes from `TomanToken.getPastVotes(account, snapshotBlock)`.
- Holder Assembly weight comes from `HolderAssembly.getPastVotes(delegate, snapshotBlock)`.
- Every new verified identity adds exactly one human voting unit; revocation removes one; wallet rotation preserves one unit.
- Delegation moves a member's one voting unit from the old delegate to the new delegate. It does not mint a new vote.
- Delegation can be submitted by the member directly or through an EIP-712 signature with a nonce and deadline. A delegatee must be an active verified member. Direct changes, revocation, and wallet recovery increment the relevant nonce to invalidate stale signatures.
- Both chambers snapshot the block immediately before proposal creation.
- Proposal quorum: token chamber 10% of past total supply; human chamber 20% of past verified members.
- All proposals in this initial release require a two-thirds supermajority in each chamber. This deliberately conservative rule avoids allowing the proposer to label a critical action as ordinary.
- Abstentions count toward quorum but not toward the decisive for/against ratio.
- Voting window is seven days; successful proposals are queued through a timelock with a 72-hour minimum delay.

## Coalition limitation

Coalitions organize members but have no independent voting power. Joining a coalition does not automatically delegate votes. Each participant must explicitly call `HolderAssembly.delegate(representative)` or sign the corresponding EIP-712 delegation.

## Trust boundaries

- Identity attestors remain trusted to ensure that different commitments represent different verified people. The on-chain mapping prevents reuse of the same active commitment, not identity fraud using multiple commitments.
- A revoked representative is immediately blocked from casting Holder Assembly ballots. Members who delegated to that representative must re-delegate to an active member; the contract does not iterate an unbounded list of delegators during revocation.
- A reserve attestor is trusted to verify bank/custody statements. The registry stores quantity deltas and evidence hashes but does not prove that fiat or tokens exist in custody.
- The current legacy redemption completion callback is rejected by the multi-asset registry because it does not identify the payout asset and quantity. Stage 4 must replace it with asset-specific, threshold-attested settlement.
- The timelock governs administrative roles. Pause and unpause remain separate operational roles pending the emergency-council phase.

## Not in this phase

ZK identity proofs, multi-provider attestation quorum, emergency council, selective freezes/appeals, cross-chain messaging, bank integrations, and front-end applications.


## Oracle and verification network

The accepted design is **multi-oracle**, **privacy-minimal**, and **consent-based** for banking and credit checks. Provider integrations are modular adapters; no single provider is a protocol dependency. Raw identity, bank, credit, tax, and document data remain encrypted off-chain. On-chain records are limited to the minimum subject commitment, claim type/result, issuer, timestamps, evidence digest, schema version, and revocation reference required by consumers.

Banking and credit checks require explicit, purpose-bound, scope-limited, time-limited consent and an authorized provider route. Provider examples are integration targets only; no government, bank, or private credit API is represented as connected until access and tests are verified.

Market-price feeds are a separate subsystem from identity/claims attestations. See [PRICE_ORACLE.md](PRICE_ORACLE.md) and [MULTI_ASSET_RESERVES.md](MULTI_ASSET_RESERVES.md), in addition to the [Oracle Network specification](ORACLE_NETWORK.md).

## Smart commerce and escrow

TOMAN Smart Commerce uses a central `TradeFactory` to create an isolated `TradeEscrow` clone per transaction. Seller acceptance is signed over buyer-specific terms; buyer acceptance is the on-chain creation call. The clone has fixed TOMAN-only funding, immutable parties and milestones, 24-hour release/refund/arbitration delays, pull claims and no admin rescue or sweep path. The arbitrator or a mutual buyer/seller signature can allocate disputed funds. Evidence hashes do not independently prove physical delivery, and no arbitration or evidence service is connected. See the [implemented Smart Commerce specification](SMART_COMMERCE.md).

See [Smart Commerce specification](SMART_COMMERCE.md).

## Delivery plan

The phased delivery sequence and exit criteria are maintained in [ROADMAP.md](ROADMAP.md).
