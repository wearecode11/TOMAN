# TOMAN Smart Commerce — Operations Runbook

## Scope

This runbook describes the Stage 7 self-hosted development service. It does not authorize mainnet deployment, real TOMAN funding, production evidence handling, or a claim that a real carrier or arbitration provider has been connected.

## Components and trust boundaries

| Component | Responsibility | Trust boundary |
| --- | --- | --- |
| TradeFactory | Checks seller EIP-712/ERC-1271 approval and creates one clone per trade | Timelock can pause new trade creation; it cannot redirect funded escrows |
| TradeEscrow | TOMAN custody, milestone release, refund, dispute, settlement and claims | Immutable per-trade implementation version; named parties and signers |
| Commerce API | Read-only chain index/lookups, delivery signature checks, encrypted evidence and docket records | Must not hold any user, carrier, arbitrator or reserve private key |
| Commerce UI | MetaMask user workflow | Wallet signs locally; client must check chain 505 and contract address |
| Commerce SDK | TypeScript integration layer | EIP-712 digest must match Factory; writes use caller's wallet |
| Delivery attestor | Signs the precise evidence/milestone/time assertion | Must be independent of buyer, seller and arbitrator; provider credentials are an external gate |
| Arbitrator | Decides a dispute split for one trade | Must be a real independent person/provider under a service contract; this repo only enforces the address named in the agreement |

## Local development

1. Configure COMMERCE_CHAIN_ID=505, a read-only COMMERCE_RPC_URL, the deployed Stage 7 TradeFactory address, private evidence directories, and a new 32-byte COMMERCE_EVIDENCE_KEY.
2. Start the API:
   \`\`\`sh
   cd commerce-api
   npm install
   npm test
   npm run typecheck
   npm start
   \`\`\`
3. Start the UI:
   \`\`\`sh
   cd commerce-ui
   npm install
   npm run dev -- --port 5180
   \`\`\`
4. Use the same browser profile as MetaMask; configure the Factory address and API URL in the UI. Connect on DotOne chain ID 505.
5. Verify GET /healthz reports the expected chain ID, Factory and a live read block.

The API defaults to 127.0.0.1:8789; the UI defaults its API URL to that address. The API CORS default is http://127.0.0.1:5180. Keep both local for development.

## Buyer/seller transaction sequence

- Agree on the complete terms off-chain, including goods/services description, quality criteria, evidence standard, all milestones, deadline, refund conditions, dispute venue and arbitrator.
- Seller signs the Factory typed data. Buyer must verify the parties, delivery-attestor and arbitrator addresses, token amount, milestone array, funding deadline, refund-after date and agreement hash before creating the trade.
- Buyer funds exactly the signed amount before the funding deadline.
- Seller uploads evidence and requests a milestone release only with the delivery attestor's signature for the exact escrow, milestone, evidence hash and timestamp.
- The buyer can add a confirmation or open a dispute. A no-objection timeout is a contractual rule, not proof that the parcel was physically delivered or the service met specifications.
- Claims are pulled by the beneficiary wallet; the API does not collect or forward TOMAN.

## Evidence handling

- Upload only minimum necessary evidence; never upload raw payment-card data, identity documents, national IDs or unrelated personal data unless a lawful purpose and retention basis has been explicitly approved.
- The API uses AES-256-GCM with a local process key and a private filesystem. This is a development adapter. Before handling real customer documents, replace it with KMS/HSM envelope encryption and private object storage, implement key rotation, deletion/legal-hold policy, authenticated retrieval and immutable access logs.
- Verify evidence hashes against the original file on client side before submission. Preserve content type, size, uploader, trade and milestone links.
- API nonce files are single-host. Before running more than one API instance, migrate nonce reservation to a transactional database/Redis with atomic unique constraints.
- Never put evidence payloads or decryption keys in application logs, blockchain calldata or public web storage.

## Disputes and arbitration

- Either trade party first opens the dispute on-chain; this freezes settlement for that trade only.
- The case docket endpoint accepts only the on-chain disputed state and a matching dispute evidence hash. The registering party must sign the EIP-712 case registration.
- Docket evidence IDs must resolve to encrypted items belonging to that same escrow.
- The docket and recorded decision can be fetched only through a fresh EIP-712 access signature from a participant/attestor of that escrow.
- The arbitrator signs the exact split and the service records the typed decision. The API never submits the transaction on behalf of the arbitrator; the arbitrator wallet must submit the resolveDispute call.
- The contract imposes a further 24-hour execution delay after the arbitrator or mutual-resolution proposal.
- If the arbitrator does not act and buyer/seller do not mutually agree, funds remain locked. There is no administrator override or automatic release.
- This is a docket and wallet-verification workflow, not an operating arbitration institution. Before real funds: appoint an independent provider, verify professional authority, sign service-level and conflict-of-interest terms, publish rules, define appeals/recusal, evidence admissibility, fees, jurisdiction and dispute deadlines.

## Future logistics, driver and arbitration integrations

The approved provider-neutral target design is documented in [LOGISTICS_AND_ARBITRATION_ARCHITECTURE.md](LOGISTICS_AND_ARBITRATION_ARCHITECTURE.md). It covers DotOne Logistics as the priority road-freight candidate, SnappBox for urban/last-mile service, Postex for parcel API integration, and future direct Iran Post/Tipax adapters. These are candidates, not connected providers. Never enable an adapter without official API documentation, sandbox verification, authorized credentials and a signed provider agreement.

The driver PWA, load marketplace, vehicle/driver credential registry, append-only location/event journal and official-waybill references are future service modules. A TOMAN-generated trip record is not an official transport waybill unless issued or authorized by the legally competent entity. Precise driver location is restricted to authorized, purpose-bound access and must have consent, retention and deletion controls.

For arbitration, parties may mutually name an eligible professional/institution, or both may expressly accept the TOMAN default panel clause. The default panel assigns a verified human arbitrator under published conflict, recusal and replacement rules. The current Stage 7 contract does not yet support dynamic post-dispute assignment from a roster; a new reviewed Factory/Escrow version is required before that mode can be used in a real escrow.

## Service production hardening (not implemented)

Before public production deployment:
- Put API behind TLS ingress, mTLS/service authentication, WAF, request quotas and IP/identity throttles.
- Replace process-local rate limiter and local nonce files with shared, atomic infrastructure.
- Replace environment-key filesystem encryption with KMS/HSM envelope encryption and dedicated object storage; document recovery/rotation.
- Add database-backed case management, tamper-evident audit, operator MFA, role separation, security monitoring and tested incident response.
- Add backup/restore, retention and deletion testing, disaster recovery and provider outage runbooks.
- Perform load, fuzz, abuse, integration and disaster-recovery tests; audit the deployed bytecode, not only the repository source.
- Establish monitoring for stuck disputes, expired attestations, claims, escrow liabilities and unclaimed balances.

## Current status

- Development API and UI exist and have dedicated CI.
- A TypeScript SDK exists and is being CI type-checked.
- The attestor is an address-based cryptographic authority. No actual carrier/inspector API or legal provider agreement is connected.
- The arbitration service is a signed case docket. No independent external arbitration firm is connected.
- No commerce Factory or Escrow is deployed/funded on mainnet by this work.
- Third-party security audit and legal review are not supplied by repository CI.
