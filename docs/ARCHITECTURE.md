# TOMAN core architecture

## Contract responsibilities

| Contract | Responsibility | Privileged role or binding |
| --- | --- | --- |
| `TomanToken` | TOMAN ERC-20, votes, permit, burn, emergency pause | One-time `issuanceController` binding; `PAUSER_ROLE`; `UNPAUSER_ROLE` |
| `ReserveRegistry` | Reserve attestations and outstanding backing accounting | `ATTESTOR_ROLE`; `REDEMPTION_CONTROLLER_ROLE` |
| `IssuanceController` | Reserve-capped, uniquely identified mint requests | `ISSUER_ROLE` |
| `RedemptionController` | Escrow, cancel/reject, payout-confirmed burn | `REDEMPTION_OPERATOR_ROLE` |

## Supply/backing invariant

Amounts are 18-decimal TOMAN base units.

- `totalSupply <= verifiedBacking` is enforced when backing is reduced.
- `availableBacking = max(verifiedBacking - totalSupply, 0)`.
- Issuance cannot exceed `availableBacking`.
- `TomanToken` permanently binds mint authority to one `IssuanceController` address; the binding cannot be replaced after configuration.
- A completed redemption burns the escrowed TOMAN and decreases `verifiedBacking` by the same amount in one atomic transaction.
- A pending, rejected, or cancelled redemption does not reduce backing.

The invariant constrains on-chain bookkeeping. It cannot prove the off-chain reserve actually exists.

## Operational trust boundaries

- A reserve attestor is trusted to verify bank/custody statements before calling `recordBackingIncrease` or `recordBackingDecrease`.
- A redemption operator is trusted to send the fiat payout before calling `completeRedemption`. The contract stores only a hash reference.
- The admin is trusted to manage roles. The deployment script hands admin rights to `GOVERNANCE_ADMIN`; that address should be a reviewed multisig or timelock, not a routine hot wallet.
- Pause and unpause are separate roles. The pause function halts ERC-20 updates; unpausing requires the separate `UNPAUSER_ROLE`.

## Explicitly out of scope for this core phase

Dual-chamber governance, verified-human identity, delegations/coalitions, selective freezing and appeals, chain-to-chain messaging, reserve oracle proofs, and bank integrations. These must be designed and reviewed before any associated role or bridge is activated.
