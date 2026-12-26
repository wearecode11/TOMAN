# TOMAN Smart Commerce API

This is a self-hosted, read-only chain gateway plus evidence and arbitration-docket service for Stage 7. It does not custody TOMAN, submit transactions, or hold wallet keys.

## Requirements

- Node.js 22.6 or newer
- A read-only HTTPS RPC endpoint for DotOne chain ID 505
- A deployed TOMAN TradeFactory and TradeEscrow implementation using the Stage 7 ABI that includes deliveryAttestor
- A private writable evidence directory
- A dedicated 32-byte AES key for local development

## Local start

From this directory:

\`\`\`sh
npm install
npm test
npm run typecheck
\`\`\`

Generate a local-only development encryption key (do not commit or paste the output into source code):

\`\`\`sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
\`\`\`

Set environment variables in the server process, then run npm start.

| Variable | Required | Meaning |
| --- | --- | --- |
| COMMERCE_CHAIN_ID | Yes | Must match the deployed factory; expected 505 for DotOne |
| COMMERCE_RPC_URL | Yes | Read-only RPC URL for that chain |
| COMMERCE_FACTORY_ADDRESS | Yes | Deployed TradeFactory address |
| COMMERCE_EVIDENCE_KEY | Yes | 32-byte hex key used for AES-256-GCM in this local implementation |
| COMMERCE_HOST | No | Defaults to 127.0.0.1; keep loopback for local development |
| COMMERCE_PORT | No | Defaults to 8789 |
| COMMERCE_CORS_ORIGIN | No | Defaults to http://127.0.0.1:5180 |
| COMMERCE_EVIDENCE_DIR | No | Defaults to ./private-evidence |
| COMMERCE_NONCE_DIR | No | Defaults to ./private-evidence/nonces |
| COMMERCE_CASE_DIR | No | Defaults to ./private-evidence/cases |

Never place COMMERCE_EVIDENCE_KEY in the browser, public Vite variables, Git, an issue, a log, or an API request. The API does not have a MetaMask private key or an arbitrator key.

## HTTP endpoints

- GET /healthz: verifies the RPC can be read and returns the configured chain ID, Factory and an explicit note that no external carrier or arbitration provider is connected.
- GET /v1/trades/:tradeId: reads the escrow, parties, deadlines, milestones, balance, and accounting invariant from the chain.
- POST /v1/evidence: stores evidence after an EIP-712 upload authorization from one of the trade participants/attestor. The supplied bytes are content-hashed and then encrypted.
- POST /v1/evidence/:id/read: decrypts an evidence item only after a fresh EIP-712 access authorization from a trade participant/attestor.
- POST /v1/delivery/verify: binds an encrypted evidence ID to the exact trade/escrow/milestone/hash, verifies the EIP-712 delivery attestation against the on-chain attestor, then verifies the configured independent reviewer signatures and quorum.
- POST /v1/arbitration/cases: after the on-chain state is Disputed, records the dispute evidence hash and the IDs of encrypted evidence items from that same escrow. Buyer or seller must sign the registration.
- POST /v1/arbitration/cases/:caseId/read: returns the docket and any recorded decision only after a fresh EIP-712 access signature from one of that escrow's buyer, seller, arbitrator or delivery-attestor addresses.
- POST /v1/arbitration/cases/:caseId/decision: verifies the named arbitrator's EIP-712 decision and checks the exact split against the escrow's current remaining TOMAN. Returns the ABI calldata and a docket record. The API does not broadcast the on-chain arbitration transaction. The arbitrator must submit it from their own wallet.

## Delivery-attestor model

The delivery attestor is a separate address selected in the seller-signed trade agreement and accepted by the buyer as part of the exact agreement. The escrow rejects zero/duplicate role addresses. A milestone release requires an EIP-712 proof binding the escrow domain, trade ID, milestone ID, evidence hash, delivery timestamp, and signature expiry. The on-chain contract rejects future timestamps, proofs older than 30 days, and signatures with an invalid/expired validity window.

This is a cryptographic authorization boundary, not a sensor or independent physical truth mechanism. It proves that the configured attestor key signed the specific claim. A transport company or inspector must actually operate that key under a separate legal/operational contract and independently verify the delivery event. No such external provider is connected by this repository.

## Evidence protection and current storage limitations

The current development adapter uses AES-256-GCM with a random 96-bit IV and an authentication tag. It stores ciphertext, IV, tag and metadata as JSON in a private local directory. Directories are created with restrictive permissions and evidence files with owner-only permissions. Upload size is limited to 10 MiB, the API checks a MIME allowlist and basic file signatures, and stored ciphertext integrity is checked on read.

This is a single-instance, self-hosted development adapter, not production-grade evidence infrastructure:

- The encryption key is supplied as a process environment variable. Production must use KMS/HSM envelope encryption with audited key rotation and separation of duties.
- Local filesystem storage must be replaced with private object storage, server-side encryption, tenant isolation, retention/legal-hold policy, immutable access audit, and tested backup/restore.
- Nonce reservations use exclusive file creation. That is appropriate only for a single host/filesystem; multi-instance deployments need an atomic shared database/Redis reservation with uniqueness constraints.
- Arbitration case records are stored in the private local case directory. Production needs durable, access-controlled, append-only case management and retention policy.
- Rate limiting is process-local and is not a substitute for gateway/WAF limits, identity-based quotas, DDoS controls or global distributed limits.
- The API has no built-in mTLS, user login, organization identity or role-management UI. Keep it on loopback/private network; a production ingress must enforce TLS, mTLS/service authentication, WAF, strict body limits and authenticated operator access.

## Non-goals and trust boundaries

- No fiat or bank integration; this API cannot attest reserve balances or redeem TOMAN.
- No automatic carrier lookup or physical-delivery oracle.
- No independent external arbitration institution, legal case management, or automated adjudication.
- No API-held wallet keys and no transaction relaying.
- Evidence hashes and signatures are commitments, not proof that a document is truthful.
- No public production deployment or real-funded escrow is included.

See the operations runbook (../docs/COMMERCE_OPERATIONS.md), security review package (../docs/SECURITY_REVIEW_PACKAGE.md), and legal review checklist (../docs/LEGAL_REVIEW_CHECKLIST.md).

## Independent human delivery review and escrow release

New TradeFactory agreements contain an immutable set of 1–5 independent delivery reviewer addresses and a quorum. The seller's EIP-712 agreement signature includes both the hash of the ordered reviewer list and the quorum; changing either invalidates that signature. The reviewer set excludes the buyer, seller, arbitrator and delivery attestor. Each escrow clone stores that same set and exposes the configured quorum/reviewer addresses.

For each milestone, the attestor signs `DeliveryAttestation` as before. Each independent reviewer then signs `DeliveryReview` over the same escrow domain, trade ID, milestone ID, evidence hash, attestor digest, reviewer address, deliveredAt and validUntil. The Commerce API's `POST /v1/delivery/verify` now requires:

- `evidenceId`: the encrypted evidence object ID; its stored metadata must match trade ID, escrow address, milestone ID and evidence hash.
- The delivery-attestor signature and exact delivery time window.
- An array `reviewerSignatures: [{ reviewer, signature }]` whose unique addresses belong to the immutable on-chain allowlist and meet the on-chain quorum.

The API verifies EOA EIP-712 signatures and returns the verified reviewer addresses/quorum. The seller submits the attestor signature plus reviewer addresses/signatures to `requestMilestoneRelease`. The contract independently checks the same reviewer allowlist, uniqueness, quorum and EIP-712 digests on-chain before it enters `ReleasePending` and starts the 24-hour challenge window. The API is therefore an extra gate, not the authority for release. Existing deployed escrows from older implementations cannot gain this protection; a new Factory/implementation version must be deployed and audited before using the reviewer workflow.

The browser flow requires each reviewer to connect the wallet named in the agreement, download the current encrypted evidence, confirm that they independently inspected it, and sign. This is a human attestation of review, not proof that the file is truthful or that TOMAN sensed physical delivery. API-side reviewer signature support currently expects 65-byte EOA signatures; production ERC-1271 reviewer support and identity onboarding require further work. Reviewer secrets are never submitted to or stored by the API.

This revision is not production-ready: contract audit, legal approval of reviewer independence/quorum rules, robust identity/credential checks for reviewers, hardened multi-instance evidence storage, key management, and test deployment remain required.
