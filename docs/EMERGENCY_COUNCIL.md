# TOMAN emergency security and appeals

## Scope

Phase 5 introduces a separate 3-of-5 Emergency Council. Its signer set is independent of the five RedemptionController settlement signers. A normal TOMAN transfer, market swap, or third-party smart-contract call does not ask the Emergency Council for signatures.

The council can:
- pause all TOMAN token movement and apply a reviewed unpause action;
- temporarily freeze one address;
- remove a temporary freeze directly or through an accepted on-chain appeal;
- record a threshold-signed appeal decision;
- pause the TOMAN margin engine with 3-of-5 signatures;
- set a short-lived margin settlement price after that market has tripped its circuit breaker, using a distinct EIP-712 action and the same 3-of-5 signer quorum.

The council cannot mint or burn another user's TOMAN, transfer or seize anyone's balance, withdraw reserve assets, change reserve quantities or oracle source reports, change normal market configuration, modify redemption requests, or administer its own signer set. Its emergency margin price is a temporary settlement-only override, not an oracle report or a new market reference.

## 3-of-5 authorization

Exactly five signer addresses are configured at deployment. The threshold is fixed at three signatures. Every action is an EIP-712 typed message bound to the chain and the deployed council contract, action-specific parameters, a global monotonic nonce and a short validity deadline (at most one hour).

Signatures must recover to configured signers and be supplied in strictly ascending recovered-address order. A third party may submit a valid signed action; the submitter does not gain any council authority. Nonces and action type hashes prevent replay or cross-action reuse.

The five emergency signers must be distinct from the five redemption settlement signers and from the reserve, issuer and identity-attestor wallets. The current contracts verify signatures with ECDSA recovery, so each signer address must be an EOA backed by its own signing key; hardware wallets may hold those EOA keys. Safe or other ERC-1271 smart-contract wallet addresses are not supported by this implementation. Five EOA addresses controlled by one recovery phrase or one person are not five independent trust domains.

Signer rotation is controlled by the Emergency Council's DEFAULT_ADMIN_ROLE. In the deployment configuration that role is transferred to TomanTimelock and removed from the deployer. A rotation therefore requires the dual-chamber Governor and at least 72 hours of timelock delay.

## Global pause

Three signatures can pause or unpause the token, each action requiring a non-zero reason hash and fresh validity window. A global pause lasts at most 72 hours. After its deadline, the first token update automatically clears the expired pause before processing the transfer, and `isEffectivelyPaused()` reports the effective state. To continue a pause beyond 72 hours, a new 3-of-5 signature set with the next nonce is required. While paused, OpenZeppelin ERC20Pausable blocks token updates, including ordinary transfers and token mint/burn updates. A pause is a system-wide stop, not the normal operating mode.

The Council holds the immediate 3-of-5 pause and unpause roles. TomanTimelock also holds those two token roles as a delayed governance recovery path if the council becomes unavailable. The deployer's temporary bootstrap pause roles are revoked during configuration. No individual operational wallet retains unilateral pause or unpause authority after deployment. If the pause has already expired, the Timelock or council may clear the expired state; no single operator can renew the emergency pause alone.

## Margin-market emergency controls

- `TomanEmergencyCouncil` can call `pauseMarginEngine` after 3-of-5 signatures. This blocks new position creation but does not disable position close or permissionless liquidation.
- When `TomanMarginEngine` trips a market circuit breaker, the Council may set a market-specific emergency settlement price through `setMarginEmergencySettlementPrice`. The EIP-712 action binds the market ID, price, price expiry, a separate short signature deadline, a non-zero reason hash and the Council nonce.
- The engine accepts this call only from its `EMERGENCY_SETTLEMENT_ROLE`, assigned to the Council at deployment. The settlement price expires no later than 24 hours after submission, remains visible through `emergencySettlementPrices(marketId)`, and is used only for health checks, closes and liquidations while the breaker is active. It cannot be used to open new positions.
- The Council does not reset a circuit breaker or alter a normal price pair. Timelock governance must review the upstream feed, reset the breaker and seed a fresh oracle reference before trading can reopen.
- The deployment verifier checks Council `PAUSER_ROLE`, `EMERGENCY_SETTLEMENT_ROLE`, and Timelock `UNPAUSER_ROLE` on the margin engine.

## Temporary account freeze

Three signatures can freeze an address for a maximum of 72 hours. The action binds the account, a non-zero reason hash, the exact expiry and the short signature deadline.

While the freeze is active, the account cannot send or receive TOMAN through ordinary user, issuer or third-party contract flows. Transfers into and out of the frozen address revert, and minting to or burning from the frozen address is blocked. There is one narrow exception: the designated `RedemptionController` contract may return TOMAN it already holds in escrow to the frozen requester when a redemption is cancelled or rejected. This exception is granted to the contract address only, not to an operator wallet, and is required to avoid trapping a customer's escrow refund. The frozen requester still cannot spend or transfer those returned tokens until the freeze is lifted or expires. The freeze expires automatically when the timestamp passes; no keeper transaction is needed.

An account cannot be emergency-frozen again while its current emergency freeze remains active. An address with a long-term governance freeze cannot have that restriction removed by the Emergency Council.

## Appeals and evidence privacy

The affected address can call `fileFreezeAppeal(evidenceHash)` while its emergency freeze is active. The contract stores only the evidence commitment, appeal sequence number and event. Identity documents, personal data, bank details, screenshots and unencrypted case text must not be put on-chain.

The actual case file and supporting evidence must be handled off-chain through a lawful, access-controlled and auditable process. The Council then records a 3-of-5 signed decision:
- accepted/release: removes the emergency freeze immediately;
- rejected/upheld: records the decision but leaves the freeze in place until its original expiry.

Only one unresolved appeal per address is allowed. A new appeal can be filed after the previous appeal is resolved. If the freeze expires before a decision, the address is already transferable again. An accepted emergency appeal cannot overturn a separate governance freeze.

This is a reconsideration by the same emergency council, not an independent court or neutral adjudicator. If an independent external reviewer is required by law or policy, that process must be staffed and provided off-chain; the contract does not create one. Marketplace or dApp trade disputes are a different problem and will use the separate Stage 7 escrow/arbitration system. This contract provides an on-chain appeal record and control path; it does not itself provide a staffed case-management service, legal adjudicator, evidence verification or external appeals portal.

## Long-term restrictions and governance

A restriction lasting beyond the emergency 72-hour window must be approved through the dual-chamber governance process. The governance proposal must pass both the TOMAN-weighted Token Chamber and the one-verified-human-one-vote Holder Assembly, then wait at least 72 hours in TomanTimelock before the token's `setGovernanceFrozen(account, frozen, reasonHash)` can be executed.

The Emergency Council has no permission to call this governance-only function. Long-term freeze and unfreeze events remain publicly observable through the token contract.

## Deployment roles

The final deployment configuration:
- grants `PAUSER_ROLE`, `UNPAUSER_ROLE` and `ACCOUNT_FREEZER_ROLE` to TomanEmergencyCouncil on the token; on the margin engine, grants `PAUSER_ROLE` and `EMERGENCY_SETTLEMENT_ROLE` to the Council and reserves `UNPAUSER_ROLE` for Timelock;
- grants only `PAUSER_ROLE` and `UNPAUSER_ROLE` to TomanTimelock for delayed recovery;
- grants TomanEmergencyCouncil's admin role to TomanTimelock;
- revokes the deployer's temporary PAUSER and UNPAUSER roles;
- keeps RedemptionController's separate 3-of-5 settlement signers unchanged.

The MetaMask deployment app therefore collects thirteen unique role/signing addresses: reserve attestor, issuer, five redemption signers, identity attestor and five emergency signers. There is no longer an individually assigned PAUSER or UNPAUSER address.

## Limitations and production requirements

- The contract enforces threshold signatures and on-chain limits; it does not prove that an incident allegation or the off-chain evidence is true.
- The public reason and evidence fields are hashes. Operators must retain the matching evidence securely and publish review procedures without exposing personal data.
- Loss or unavailability of three emergency keys prevents immediate council action. Governance can rotate signers through the timelock, but that is not an immediate emergency path.
- A global pause blocks all token updates, including redemptions and issuance, for at most 72 hours without a fresh 3-of-5 renewal. A frozen Processing/Disputed redemption remains subject to its own settlement signers; the emergency council cannot complete, reject or refund that redemption.
- Emergency freezes do not transfer, confiscate or burn the target's tokens. They block ordinary token updates involving that address; the only inbound exception is a refund from the designated RedemptionController for TOMAN already escrowed before the freeze.
- No monitoring service, incident-response team, case-management portal, key-management service, or independent security audit is supplied by these contracts.
- The contracts are not deployed. The design is not audit or legal approval, and does not authorize the use of force-freezing outside applicable law.

