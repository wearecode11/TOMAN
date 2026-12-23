# TOMAN Smart Commerce & Escrow

**Status:** Stage 7 implementation is present on `feat/toman-phase-01-economic-spec` and CI-validated on source commit `b16a4058b30faa0fb21fb319e66bfe50580f90b6` (177 Foundry tests, no failures or skipped tests; MetaMask UI build and 15 deployment artifacts passed). Independent security review remains outstanding. No commerce escrow has been deployed to a public network or funded.

## Scope and separation of funds

TOMAN Smart Commerce is a TOMAN-only contractual escrow layer. It is not a reserve, issuance, redemption, or spot-market liquidity contract. A funded trade is not counted as reserve backing, does not increase minting capacity, and cannot be used by the reserve registry.

The system has two on-chain components:

- `TradeFactory`: verifies the seller's acceptance of the buyer-specific, trade-specific terms, creates a minimal-proxy clone and registers a unique trade ID. The factory stores no customer escrow balance.
- `TradeEscrow`: one immutable-code, isolated instance for one trade. It owns the trade's TOMAN, milestones, deadline, dispute and claim accounting.

The factory deploys one `TradeEscrow` implementation from its constructor. The implementation embeds the deploying factory address as an immutable; its initializer can only be called by that factory. Every clone has separate storage. The factory has no implementation-upgrade or arbitrary-escrow-call function. A new reviewed factory version is required to change future escrow semantics; already-created trades keep their original code.

## Agreement and trade creation

1. Buyer submits `createTrade` with the seller, independent arbitrator, total TOMAN amount, milestone amounts, a funding deadline, a separate refund-after timestamp and a non-zero agreement digest.
2. The buyer's transaction is the buyer's on-chain acceptance.
3. The seller signs an EIP-712 `TradeAgreement` digest. It binds the factory domain, chain, trade ID, buyer, seller, arbitrator, total amount, funding deadline, refund-after timestamp, agreement digest, exact milestone array hash and signature deadline. EOA and ERC-1271 seller signatures are supported by OpenZeppelin `SignatureChecker`.
4. The factory checks that the funding deadline is at least 24 hours after creation, the seller-signature deadline does not exceed the funding deadline, and the refund-after time is at least 24 hours after the funding deadline. It also checks that milestone amounts are positive, there are 1–32 milestones, and their sum equals the exact trade amount. It then clones and initializes the escrow in the same transaction.
5. The agreement document and private attachments stay off-chain. Only their digest and the minimum operational evidence hashes are stored on-chain.

The arbitrator must be a non-zero third party, distinct from both buyer and seller. Seller acceptance cannot be replayed for another buyer, trade ID, chain or factory. Changing either deadline changes the signed digest.

## Funding and accounting

- The configured TOMAN token is immutable; no other ERC-20 can be deposited.
- Only the buyer may fund, once, before the seller-signed funding deadline, for the exact agreed total. Funding after the deadline is rejected; either party can cancel the still-unfunded trade. The refund-after timestamp is separate and at least 24 hours after the funding deadline, giving the seller a minimum buffer even when the buyer funds at the last allowed moment. The escrow measures the balance delta and rejects fee-on-transfer or short deposits.
- Each trade keeps a separate ledger: `remainingBalance`, `totalClaimable`, `totalAllocated` and `totalClaimed`.
- Core conservation invariant after funding: `totalFunded = totalAllocated + remainingBalance`. On-chain token liability is `remainingBalance + totalClaimable`; the contract checks that its TOMAN balance is not below this amount after settlement operations.
- Releases and refunds create pull claims. Beneficiaries must call `claim()`; the contract pays only the caller's own wallet. A relayer cannot redirect someone else's claim.
- No factory owner, arbitrator, emergency operator or admin can sweep, seize, redirect or change an escrow's token, buyer, seller, amounts or terms. There is no generic rescue/withdraw function.

## Milestones and the 24-hour challenge window

A seller can submit one delivery-evidence hash for each pre-agreed milestone. That milestone enters `ReleasePending` and starts a fixed 24-hour window. The buyer may place a confirmation hash on-chain, but explicit confirmation does not bypass the delay. After the window, anyone can finalize the milestone and the amount becomes claimable by the seller, unless a party opened a dispute first.

The signed agreement must make this no-objection timeout rule explicit: a hash and a timeout are not proof that goods physically arrived, are complete, or meet quality requirements. The system does not automatically infer physical delivery from a carrier scan, oracle, missing response or elapsed time. Stage 7 stores evidence commitments; it does not yet verify external carrier/inspector credentials or operate an evidence review service.

## Refunds and disputes

- The buyer may request a refund only after the agreed `refundAfter` timestamp, for the unallocated remaining balance, when no milestone release is awaiting finalization. A buyer cannot wait until the refund window has opened and only then deposit TOMAN because funding is already closed.
- Refund request starts a separate 24-hour seller challenge window. It does not pay automatically at the deadline.
- Buyer or seller can open a dispute while value remains in escrow. A dispute freezes only that trade; other escrows and ordinary TOMAN transfers remain unaffected.
- The named arbitrator may propose an exact seller/buyer split of the remaining balance. The resolution gets a further 24-hour execution delay.
- Alternatively, the buyer and seller can sign the same EIP-712 split (with nonce and deadline) to settle without waiting for the arbitrator. This provides a liveness path if both parties agree.
- After the resolution delay, anyone may execute the allocation. Claims are still pull-based.

There is deliberately no admin timeout that automatically sends disputed funds to either party. If the arbitrator is unavailable and the parties do not mutually sign a resolution, the disputed balance remains locked. This is a material liveness risk that requires a real arbitration service, contractual service levels and an independent legal process before real funds are used.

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
- Evidence hashes are not proof of evidence truth. Actual documents and personal data must remain encrypted off-chain and be handled under lawful retention and privacy procedures.

## Implementation files and current gates

- `src/commerce/TradeFactory.sol`
- `src/commerce/TradeEscrow.sol`
- `test/TradeEscrow.t.sol`
- Deployment flow: `TradeFactory` is the fifteenth top-level deployment item. Its constructor also deploys the shared `TradeEscrow` implementation used by its clones.
- The MetaMask deployment UI verifies the factory's TOMAN token, implementation bytecode, Timelock admin and pause roles.

The Solidity tests cover isolated clone creation, seller-signature binding and replay, funding-deadline expiry and minimum refund buffer, exact funding, milestone delay, buyer confirmation, dispute freeze, arbitrator split, mutual signed resolution, refund delay, refund dispute, pull-claim isolation and pausing new creation without disabling existing trades.

**Not a production launch:** no escrow is deployed or funded, no arbitrator service or evidence backend is connected, no front-end/API/SDK is provided in this stage, and no independent audit or legal review has been completed. Do not use real funds until the contract audit, arbitration rules, consumer/merchant terms, jurisdictional review and operational evidence process are approved.
