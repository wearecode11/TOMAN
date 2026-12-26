# TOMAN Smart Commerce & Escrow

**Status:** Stage 7 contracts, self-hosted Commerce API, browser workspace and repository-local TypeScript SDK are implemented and CI-validated. On head `757aa3525c3194e8f38876a43987913a2f3e5c31`, Solidity CI run 485 passed 180 Foundry tests (0 failed, 0 skipped), deployment build and 15 artifacts. Smart Commerce CI run 58 passed API tests/typecheck, UI build and SDK typecheck. Independent audit and legal review remain outstanding. No commerce escrow has been deployed to a public network or funded.

## Scope and separation of funds

TOMAN Smart Commerce is a TOMAN-only contractual escrow layer. It is not a reserve, issuance, redemption, or spot-market liquidity contract. A funded trade is not counted as reserve backing, does not increase minting capacity, and cannot be used by the reserve registry.

The system has two on-chain components:

- `TradeFactory`: verifies the seller's acceptance of the buyer-specific, trade-specific terms, creates a minimal-proxy clone and registers a unique trade ID. The factory stores no customer escrow balance.
- `TradeEscrow`: one immutable-code, isolated instance for one trade. It owns the trade's TOMAN, milestones, deadline, dispute and claim accounting.

The factory deploys one `TradeEscrow` implementation from its constructor. The implementation embeds the deploying factory address as an immutable; its initializer can only be called by that factory. Every clone has separate storage. The factory has no implementation-upgrade or arbitrary-escrow-call function. A new reviewed factory version is required to change future escrow semantics; already-created trades keep their original code.

## Agreement and trade creation

1. Buyer submits `createTrade` with the seller, independent arbitrator, independent delivery-attestor address, total TOMAN amount, milestone amounts, a funding deadline, a separate refund-after timestamp and a non-zero agreement digest.
2. The buyer's transaction is the buyer's on-chain acceptance.
3. The seller signs an EIP-712 `TradeAgreement` digest. It binds the factory domain, chain, trade ID, buyer, seller, arbitrator, delivery attestor, total amount, funding deadline, refund-after timestamp, agreement digest, exact milestone array hash and signature deadline. EOA and ERC-1271 seller signatures are supported by OpenZeppelin `SignatureChecker`.
4. The factory checks that the funding deadline is at least 24 hours after creation, the seller-signature deadline does not exceed the funding deadline, and the refund-after time is at least 24 hours after the funding deadline. It also checks that milestone amounts are positive, there are 1–32 milestones, and their sum equals the exact trade amount. It then clones and initializes the escrow in the same transaction.
5. The agreement document and private attachments stay off-chain. Only their digest and the minimum operational evidence hashes are stored on-chain.

The arbitrator and delivery attestor must be non-zero third parties, distinct from buyer, seller and each other. Seller acceptance cannot be replayed for another buyer, trade ID, chain or factory. Changing either deadline, signer or milestone array changes the signed digest.

## Funding and accounting

- The configured TOMAN token is immutable; no other ERC-20 can be deposited.
- Only the buyer may fund, once, before the seller-signed funding deadline, for the exact agreed total. Funding after the deadline is rejected; either party can cancel the still-unfunded trade. The refund-after timestamp is separate and at least 24 hours after the funding deadline, giving the seller a minimum buffer even when the buyer funds at the last allowed moment. The escrow measures the balance delta and rejects fee-on-transfer or short deposits.
- Each trade keeps a separate ledger: `remainingBalance`, `totalClaimable`, `totalAllocated` and `totalClaimed`.
- Core conservation invariant after funding: `totalFunded = totalAllocated + remainingBalance`. On-chain token liability is `remainingBalance + totalClaimable`; the contract checks that its TOMAN balance is not below this amount after settlement operations.
- Releases and refunds create pull claims. Beneficiaries must call `claim()`; the contract pays only the caller's own wallet. A relayer cannot redirect someone else's claim.
- No factory owner, arbitrator, emergency operator or admin can sweep, seize, redirect or change an escrow's token, buyer, seller, amounts or terms. There is no generic rescue/withdraw function.

## Milestones and the 24-hour challenge window

A seller can submit one delivery-evidence hash for each pre-agreed milestone, but the hash by itself is insufficient to start release. The escrow requires an EIP-712 signature from the independent `deliveryAttestor` address bound into the seller-signed agreement. The signature binds the escrow EIP-712 domain, trade ID, milestone ID, evidence hash, deliveredAt timestamp and validUntil. The contract rejects proofs from the future, proofs older than 30 days, and signatures outside their validity window. Only then does the milestone enter `ReleasePending` and start the fixed 24-hour buyer challenge window. The buyer may place a confirmation hash on-chain, but explicit confirmation does not bypass the delay. After the window, anyone can finalize the milestone and the amount becomes claimable by the seller, unless a party opened a dispute first.

The Commerce API verifies the proof against the on-chain attestor address. The browser workspace lets the designated attestor sign through MetaMask; the seller then submits the same signature to the contract. The API also supports signed evidence upload/read requests, validates content hashes and file types, encrypts evidence using AES-256-GCM in the current self-hosted adapter, and enforces single-use local nonces.

**Physical-delivery limitation:** a valid signature proves that the configured attestor key authorized the claim, not that a parcel physically arrived or a service met quality criteria. No carrier API, inspector institution, GPS/IoT device, proof-of-delivery partner, provider KMS/HSM or service contract is connected. A real provider must independently verify its evidence and operate the attestor key under a reviewed contract. A hash, signed statement and timeout are not objective proof of delivery.

**Extensible logistics and arbitration target:** [LOGISTICS_AND_ARBITRATION_ARCHITECTURE.md](LOGISTICS_AND_ARBITRATION_ARCHITECTURE.md) defines replaceable carrier adapters, driver/vehicle onboarding, live tracking, the official-waybill boundary, and party-selected or mutually accepted TOMAN-panel arbitration. None of the listed carriers or arbitration professionals is currently connected or credentialed by this repository. The current escrow version binds one arbitrator and one delivery-attestor address at trade creation; `resolveDispute` can only be called by that exact arbitrator address. A TOMAN roster that appoints a human after a dispute therefore needs a reviewed Factory/Escrow version change, not only an API/database update. The delivery-attestor address is likewise immutable for an existing trade.

## Refunds and disputes

- The buyer may request a refund only after the agreed `refundAfter` timestamp, for the unallocated remaining balance, when no milestone release is awaiting finalization. A buyer cannot wait until the refund window has opened and only then deposit TOMAN because funding is already closed.
- Refund request starts a separate 24-hour seller challenge window. It does not pay automatically at the deadline.
- Buyer or seller can open a dispute while value remains in escrow. A dispute freezes only that trade; other escrows and ordinary TOMAN transfers remain unaffected.
- The named arbitrator may propose an exact seller/buyer split of the remaining balance. The resolution gets a further 24-hour execution delay.
- The API exposes a signed arbitration docket. A party can register a case only after the escrow is on-chain `Disputed`, the evidence hash matches the contract's dispute hash, and each referenced encrypted evidence item belongs to the same escrow. The registering party signs an EIP-712 record.
- The named arbitrator signs the exact split, decision hash, expiry and nonce. The API validates the signature and confirms that seller award plus buyer refund equals the current remaining balance. It records the docket decision and returns the on-chain call data; the arbitrator must still submit the transaction from the arbitrator wallet. A participant/attestor can retrieve the docket and any recorded decision only after a separate EIP-712 access signature. The UI and SDK include a retry path to submit a previously recorded decision if the first wallet transaction fails.
- Alternatively, the buyer and seller can sign the same EIP-712 split (with nonce and deadline) directly on-chain to settle without waiting for the arbitrator. This provides a liveness path if both parties agree.
- After the resolution delay, anyone may execute the allocation. Claims are still pull-based.

This is a technical docket and named-wallet arbitration workflow, not an operating independent arbitration institution. No external arbitration provider, professional credential verification, hearing service, case officer, legal enforcement or service-level commitment is connected. There is deliberately no admin timeout that automatically sends disputed funds to either party. If the arbitrator is unavailable and the parties do not mutually sign a resolution, the disputed balance remains locked. A real independent provider, signed service contract, conflicts/recusal rules, procedural safeguards and legal review are mandatory before real funds are used.

## State model

Trade-level states:

`Created → Funded → InProgress → Settled`

Alternative paths:

- `Created → Cancelled` before funding, by either party.
- `Funded / InProgress → Disputed → Resolved` after arbitrator or mutual resolution.
- `Funded / InProgress → Refunded` only after a buyer-initiated refund request, its 24-hour challenge period and no dispute.

Milestones independently move from `Pending → ReleasePending → Released`. A dispute prevents all further milestone finalization and refund finalization for that escrow. No party can unilaterally change a milestone amount after funding.

## Operational controls and limitations

- `TradeFactory` can be paused for **new trade creation only** by its Timelock-controlled pause roles. Existing escrows remain usable and funds are not moved by pausing the factory.
- The factory is deployed with its immutable TOMAN token and its implementation address. The main deployment flow places factory administration under the dual-chamber Timelock.
- A frozen buyer or seller may be unable to receive a claim until the TOMAN account restriction is lifted. The claim remains accounted for and is not redirected to another wallet.
- Global TOMAN pause can temporarily stop deposits and claims at the token layer; once the token is unpaused, the isolated escrow state remains intact.
- No protocol fee, merchant fee, platform fee, reputation score, invoice engine, credit check, recurring order, insurance or external payment rail is implemented in this stage.
- Evidence hashes and EIP-712 signatures do not prove physical-delivery truth. The current API stores encrypted evidence on a private local filesystem with a process-supplied AES key and local single-host nonce files. Production requires KMS/HSM envelope encryption, private object storage, key rotation, shared atomic nonce storage, immutable access logs, authenticated ingress and retention/deletion controls.

## Implementation files and current gates

- `src/commerce/TradeFactory.sol`
- `src/commerce/TradeEscrow.sol`
- `test/TradeEscrow.t.sol`
- `commerce-api/`: read-only chain API, signed delivery proof verification, AES-256-GCM evidence store, signed evidence access and arbitration docket endpoints.
- `commerce-ui/`: MetaMask buyer/seller/attestor/arbitrator workspace.
- `commerce-sdk/`: viem TypeScript SDK with EIP-712 digest cross-checks against TradeFactory.
- `docs/COMMERCE_OPERATIONS.md`, `docs/SECURITY_REVIEW_PACKAGE.md`, `docs/LEGAL_REVIEW_CHECKLIST.md`.
- Deployment flow: `TradeFactory` is the fifteenth top-level deployment item. Its constructor also deploys the shared `TradeEscrow` implementation used by its clones.
- The MetaMask deployment UI verifies the factory's TOMAN token, implementation bytecode, Timelock admin and pause roles.

The Solidity tests cover isolated clone creation, seller-signature binding and replay, funding-deadline expiry and minimum refund buffer, exact funding, attestor signature binding/wrong signer/wrong milestone/future and stale proofs, milestone delay, buyer confirmation, dispute freeze, arbitrator split, mutual signed resolution, refund delay, refund dispute, pull-claim isolation and pausing new creation without disabling existing trades. Smart Commerce CI separately tests typed delivery proof verification (including historical events with current signatures), evidence encryption/integrity, nonce replay protection, write-once arbitration case/decision records, API typecheck, UI build and SDK typecheck.

**Not a production launch:** no escrow is deployed or funded on mainnet. The API, UI and SDK are development implementations. No carrier/inspector provider or independent arbitration institution is connected. Local evidence encryption/nonce/case storage must be replaced with hardened production infrastructure. No independent audit, signed legal opinion, or provider contract has been completed. Do not use real funds until the independent contract/application audit, remediation verification, provider agreements, arbitration rules, consumer/merchant terms, jurisdictional review and operational evidence process are approved.

## Independent human delivery-review quorum (new contract gate)

The latest Stage 7 contract work changes the release condition so that one attestor signature and a 24-hour delay are no longer sufficient. Trade agreements now bind an ordered list of 1–5 independent delivery reviewers and a seller-signed quorum. The allowlist rejects zero/duplicate addresses and any address that is the buyer, seller, arbitrator or delivery attestor. Each milestone release request must include at least the configured number of unique reviewer signatures.

Each review is EIP-712 typed data over the escrow domain and the exact `tradeId`, `milestoneId`, `evidenceHash`, attestor digest, reviewer address, `deliveredAt` and `validUntil`. The contract checks these signatures with OpenZeppelin `SignatureChecker`, stores the reviewer addresses against the milestone, emits `MilestoneReviewAccepted`, and includes a reviewer-set hash/count in `MilestoneReleaseRequested`. Only after the quorum passes does the 24-hour challenge window begin. API verification is additional: `POST /v1/delivery/verify` requires the encrypted evidence ID and checks its metadata bindings plus the same reviewer quorum; it does not replace on-chain validation.

The MetaMask UI adds reviewer/quorum fields to the seller-signed terms. A reviewer connects the agreed wallet, downloads the encrypted evidence and explicitly confirms independent inspection before signing. The seller assembles the reviewer signatures and requests release. The API currently verifies 65-byte EOA signatures; contract-side ERC-1271 verification exists via `SignatureChecker`, but API-side ERC-1271 verification is not implemented yet.

**Human review is not physical sensing:** reviewer signatures prove the configured wallets approved a specific evidence hash and delivery claim. They do not prove the document is truthful or that a parcel physically arrived. No carrier provider, GPS device or independent arbitration institution has been connected. Existing deployed escrow clones cannot gain this new gate; a new audited Factory/implementation version is required. This code must not be used with real funds before Foundry, API, SDK, UI CI passes and independent contract/application/legal review completes.
