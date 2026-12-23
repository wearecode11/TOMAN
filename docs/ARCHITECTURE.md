# TOMAN architecture

## Contract map

| Contract | Responsibility |
| --- | --- |
| `TomanToken` | TOMAN ERC-20, Permit, token voting checkpoints, holder burn, pause/unpause |
| `ReserveRegistry` | Off-chain reserve attestations and reported backing accounting |
| `IssuanceController` | Single-use, reserve-capped mint requests |
| `RedemptionController` | Escrow, cancel/reject and payout-confirmed burn |
| `IdentityRegistry` | One active identity commitment mapped to one wallet |
| `HolderAssembly` | One checkpointed vote per verified identity, delegation and signed delegation |
| `CoalitionManager` | Opt-in member groups and representative selection |
| `DualChamberGovernor` | Independent token and human chamber voting; requires both to approve |
| `TomanTimelock` | At least 72 hours between scheduling and execution |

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
- A reserve attestor is trusted to verify bank/custody statements. The registry does not prove that fiat exists.
- A redemption operator is trusted to send the fiat payout before completing a redemption.
- The timelock governs administrative roles. Pause and unpause remain separate operational roles pending the emergency-council phase.

## Not in this phase

ZK identity proofs, multi-provider attestation quorum, emergency council, selective freezes/appeals, cross-chain messaging, bank integrations, and front-end applications.
