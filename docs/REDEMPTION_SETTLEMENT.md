# TOMAN request-bound redemption and settlement

## Status

The development branch contains the request-bound redemption state machine, per-asset payout quote and reserve lock, EIP-712 threshold approvals, replay protection, dispute/rejection/expiry paths, and atomic TOMAN burn plus asset-specific reserve reduction.

The deployment tooling initializes **3-of-5** independent settlement signers. This is code and test coverage, not an operating payment service. No bank, payment gateway, custodian, or off-chain payout adapter is connected. A signature quorum is an accountable attestation by trusted signers; it is not cryptographic proof that a bank transfer occurred.

## 1. User request

The holder calls:

`requestRedemption(tomanAmount, assetId, beneficiaryCommitment, minPayoutAmount, expiresAt)`

The request binds:

- TOMAN amount (18-decimal token base units);
- selected reserve payout asset ID (`IRR`, `USDT`, `DAI`, or `DOTO`);
- exact payout quantity in that asset's native smallest units;
- oracle price and observation timestamp used for the quote;
- a non-zero beneficiary commitment;
- minimum acceptable payout amount;
- creation time and expiry.

Do not put the beneficiary's name, bank account, national ID, bank statement, payment instructions, or payment-provider credentials on-chain. The beneficiary commitment should be a salted commitment to an encrypted off-chain instruction record, stored under appropriate legal basis and access controls.

The contract obtains its payout quote from `ReserveRegistry.quoteRedemptionPayout`. The user may set `minPayoutAmount` to reject a quote below their acceptable amount. The exact calculated quantity is stored in the request and cannot be changed by an operator.

### Payout conversion

For a TOMAN amount in token base units and an oracle price expressed as IRR per whole payout asset:

`payoutAssetBaseUnits = floor(tomanAmountBaseUnits * 10 * 10^assetDecimals / irrPerAssetWad)`

- IRR has a fixed price of 1 IRR per IRR and zero decimals in the off-chain accounting ledger.
- USDT uses `IRR_PER_USDT`.
- DAI uses `IRR_PER_DAI`.
- DOTO composes `USDT_PER_DOTO × IRR_PER_USDT`.
- Price observations must be fresh. Missing, zero, future-dated, or stale prices fail closed.
- The calculation rounds down to the payout asset's smallest unit. Any sub-unit residual is not paid.
- Reserve haircuts affect issuance eligibility, not the nominal payout conversion rate.

The request lifetime is bounded: at least five minutes and at most seven days.

## 2. Reserve quantity lock and overbooking protection

Once the quote is accepted:

1. TOMAN moves into the RedemptionController escrow.
2. The exact payout asset quantity is locked in ReserveRegistry under a unique redemption ID.
3. That quantity remains included in reserve backing while the payout is pending/processing, but it is excluded from the asset's available-to-redemptions quantity.
4. Reserve attestors cannot reduce a balance below the quantity already locked for redemption.
5. The same reserve units cannot be reserved by another request.

This prevents several pending users from each receiving a quote against the same final units of one reserve asset.

The lock does not prove custody. The asset balance is still based on authorized off-chain reserve attestations and reconciliation.

## 3. Processing approval before payment

A newly created request has status `Pending`. The holder may cancel only while it is Pending.

The payment service must not send any external payout until the `startProcessing` transaction is finalized on-chain. `startProcessing` requires the configured signer threshold to approve the exact request, including TOMAN amount, payout asset, payout amount, quote price/timestamp, beneficiary commitment, nonce, and signature expiry.

After the threshold approval is accepted, status changes to `Processing`. The holder can no longer unilaterally cancel the request. This prevents a user from cancelling after the settlement service has begun the external payment process.

## 4. EIP-712 payout attestation and atomic completion

After the external payout is actually completed, the configured signers attest to the exact payout. The signed `PayoutAttestation` binds:

- request ID and TOMAN amount;
- selected asset ID and exact payout quantity;
- quote price and observation timestamp;
- beneficiary commitment;
- unique payout reference hash;
- request-local attestation nonce and `validUntil`.

The digest uses the EIP-712 domain `TOMAN Redemption Controller`, version `1`, the current chain ID, and the deployed controller address. It also binds `payoutCompletedAt`, the signed time at which the off-chain payment was actually completed. The contract exposes digest helper functions for integrators. The payout attestation itself must be freshly valid when submitted (maximum one-hour validity window), even if the payment timestamp is earlier.

A submission must contain at least the configured threshold of valid signatures. Signatures must be sorted by recovered signer address; duplicate signers and unconfigured signers are rejected. The nonce starts at 1 per request and advances after every successful threshold-attested state transition. The payout reference hash is globally single-use.

When completion succeeds, one EVM transaction:

1. marks the request Completed;
2. burns exactly the escrowed TOMAN amount;
3. consumes exactly the previously locked reserve asset ID and quantity;
4. records the payout reference hash as a private-reference commitment;
5. checks that the remaining eligible reserve backing still covers remaining TOMAN supply.

If burning, reserve consumption, report uniqueness, or the solvency check fails, the whole transaction reverts. There cannot be a committed TOMAN burn without the matching reserve reduction, or vice versa.

## 5. Rejection, dispute, cancellation and expiry

| State | Allowed transition | Who can trigger it |
| --- | --- | --- |
| Pending | Processing | Threshold settlement signers |
| Pending | Cancelled | Requester |
| Pending | Rejected | Threshold settlement signers |
| Pending | Expired | Anyone, after `expiresAt` |
| Processing | Completed | Threshold payout attestation |
| Processing | Disputed | Requester |
| Processing | Rejected | Threshold settlement signers |
| Disputed | Completed | Threshold payout attestation |
| Disputed | Rejected | Threshold settlement signers |

Cancellation, rejection, and expiry release the reserve lock and return the escrowed TOMAN. Only a request that remains Pending can be automatically expired and refunded. Once it enters Processing or Disputed, it may already have caused an external payment; it cannot be automatically refunded solely because the deadline passed. It remains locked until a threshold-signed payout completion or threshold-signed rejection resolves it. Rejection may be attested after the request deadline with a fresh signature window, so signers can confirm that no payment occurred and safely return the TOMAN. Dispute evidence itself is kept off-chain; only a reason hash is recorded.

### Off-chain / on-chain timing risk

An external bank or payment gateway transfer cannot be made atomic with an EVM transaction by this contract alone. The code therefore requires a threshold approval before payment starts and a separate threshold attestation after payment is completed. Operational controls must:

- never send payment before the Processing transaction has finalised;
- never initiate payment after the request expiry;
- avoid initiating payment near expiry, leaving enough time for bank settlement;
- include the actual payment-completion timestamp in the payout attestation. If payment occurred before expiry but the chain submission is delayed, signers can attest to that pre-expiry timestamp and submit a fresh signature after expiry;
- monitor payout references and submit the signed completion promptly;
- if no payment occurred by expiry, obtain threshold-signed rejection before releasing a Processing/Disputed request;
- escalate a payout with missing on-chain completion to human review.

If an external payout is sent before expiry but the on-chain completion is delayed, the signer quorum must attest the actual pre-expiry `payoutCompletedAt` timestamp. The EVM still cannot independently verify that timestamp; it trusts the configured quorum. If the quorum is unavailable, the request remains locked rather than being automatically refunded, avoiding a possible double payout. This is a material liveness and trust boundary. The separate Stage 5 Emergency Council cannot complete, reject, unlock or refund a redemption request, so it is not a recovery quorum for this workflow; the payment-service runbook must define how the settlement signer set is restored and how unpaid requests are safely rejected. Do not describe the off-chain payout as atomic or trustless.

## 6. Settlement signer administration

The constructor requires at least two unique signers and a threshold of at least two. The MetaMask deployment path and Foundry deployment script initialize **3-of-5**:

- the existing `REDEMPTION_OPERATOR` environment/UI field is retained as settlement signer 1;
- four additional distinct addresses are supplied as `REDEMPTION_SIGNER_2` through `REDEMPTION_SIGNER_5`;
- all five signers must be different from the deployer and all other operational role addresses.

After deployment, the RedemptionController admin is transferred to the TomanTimelock. Signer addition/removal and threshold changes therefore require the governance timelock after the initial bootstrap. The contract will not allow reducing the signer set below the current threshold or lowering the threshold below two.

The current signer verifier uses ECDSA recovery, so every configured signer must be an EOA address backed by a distinct signing key; hardware wallets can protect those EOA keys. Safe or other ERC-1271 smart-contract wallet addresses are not supported unless the contract is extended to use an ERC-1271-aware signature checker. Five EOA accounts derived from one recovery phrase or controlled by one person are not five independent security domains. Never put signer private keys in the browser deployer, Git, chat, source code, or a committed environment file.

## 7. Interfaces added

### RedemptionController

- `requestRedemption(tomanAmount, assetId, beneficiaryCommitment, minPayoutAmount, expiresAt)`
- `startProcessing(requestId, validUntil, nonce, signatures)`
- `completeRedemption(requestId, payoutReferenceHash, payoutCompletedAt, validUntil, nonce, signatures)`
- `rejectRedemption(requestId, reasonHash, validUntil, nonce, signatures)`
- `openDispute(requestId, reasonHash)`
- `cancelRedemption(requestId)`
- `expireRedemption(requestId)`
- `processingApprovalDigest(requestId, validUntil, nonce)`
- `payoutAttestationDigest(requestId, payoutReferenceHash, payoutCompletedAt, validUntil, nonce)`
- `rejectionAttestationDigest(requestId, reasonHash, validUntil, nonce)`

### ReserveRegistry

- `quoteRedemptionPayout(assetId, tomanAmount)`
- `reserveRedemptionBacking(redemptionId, assetId, amount)`
- `releaseRedemptionBacking(redemptionId)`
- `consumeRedemptionBacking(redemptionId, assetId, amount, payoutReferenceHash)`
- `availableAssetQuantity(assetId)`
- `reservedRedemptionQuantity(assetId)`

## 8. Production gates still outstanding

- Independent security audit of the controller, EIP-712 domain/signing integration, nonce/state machine, reserve lock and atomic consumption.
- Integration of authorized bank/payment-provider rails and reconciliation service.
- Production EOA signer key management using hardware-backed wallets or an HSM/KMS signing service. Current ECDSA recovery does not support Safe/ERC-1271 contract-wallet signers.
- Documented beneficiary verification, legal eligibility, AML/sanctions requirements, fees, payout cutoffs, refunds, complaints and dispute procedures.
- Independent reserve custody, reconciliation, and threshold reserve attestation. The current ReserveRegistry quantity report path still accepts one authorized reserve attestor per update.
- Live price feed polling, signer infrastructure and pair configuration for every enabled payout asset.
- Load, fuzz, invariant and fork tests, plus operator runbooks and monitoring.

No bank transfer, payment service, reserve custody, signer service, or production payout has been connected by this code change. The contracts have not been deployed and are not independently audited.
