# TOMAN A2A owner-signing handoff

**Current provisional public host:** `https://toman.uptobox.online`  
**Owner-key API:** `/v1/integrations/a2a/mandate-keys`  
**MCP challenge tool:** `toman_a2a_owner_key_challenge`

## Security objective

ChatGPT and other MCP clients may help prepare and explain an A2A delegation, but they must never possess or use the owner's private signing key. The cryptographic boundary remains the authenticated TOMAN first-party browser client (or a future hardware-wallet signer).

## Implemented flow

1. The user authenticates to TOMAN with the normal OAuth-backed account.
2. ChatGPT may call `toman_a2a_owner_key_status` to inspect enrollment status.
3. If no key is enrolled, ChatGPT may call `toman_a2a_owner_key_challenge`. The server creates a random, five-minute, tenant/owner-bound challenge and writes an audit event. The MCP result contains only the challenge ID, exact message and expiry.
4. The user continues in TOMAN's first-party browser signing flow. The browser creates or accesses a P-256 key locally and signs the exact challenge message with Web Crypto. The private key is not uploaded.
5. The browser submits the public P-256 JWK and proof signature to `POST /v1/integrations/a2a/mandate-keys/register`. The server verifies proof of possession, binds the key to the authenticated tenant and owner, and permits only one active enrollment through `putIfAbsent`.
6. Before a delegation, the user reviews the exact remote agent, task, sharing consent, data classes, allowed outputs, expiry and output cap in TOMAN. The browser constructs the canonical `TOMAN-A2A-MANDATE-V1` message and signs it locally.
7. The browser sends the exact mandate, nonce, key ID and signature to `POST /v1/integrations/a2a/:id/tasks`. The server independently reconstructs the canonical payload, checks owner/key binding, validates the signature and reserves the nonce with `putIfAbsent` before contacting the remote agent. A repeated nonce is rejected.
8. If the remote agent is configured for bilateral acceptance, its pinned public key and signed response are verified before output is trusted or exposed. Remote output remains untrusted content.

## MCP boundary

The new `toman_a2a_owner_key_challenge` MCP tool is deliberately limited to challenge creation. It does not:
- generate, import, export or store a private key;
- sign a challenge or mandate;
- register a public key;
- submit an A2A task;
- grant the remote agent any execution authority.

MCP does not receive a signature request that it can silently approve. A future MCP-to-browser handoff may open a first-party confirmation page, but that page must display the canonical payload and require a direct user gesture before invoking Web Crypto or a hardware wallet. It must authenticate the same TOMAN account, enforce strict origin/CSRF protections, show the destination and all mandate limits, and return only the signature to the authenticated TOMAN API. Do not implement signing in an iframe controlled by ChatGPT or in a model/tool runtime.

## Operational limitations

- The owner-key enrollment API and mandate-signing API exist; the MCP challenge tool now exposes the first safe handoff step. A polished first-party browser signing screen and deep-link callback from ChatGPT are still required before describing this as a complete ChatGPT-initiated delegation flow.
- The currently enrolled key is P-256 Web Crypto based. Browser storage persistence, device migration, backup/recovery, hardware-wallet support, key rotation and revocation policy need separate implementation and review. Do not promise recovery if browser storage is cleared.
- The first-party browser client must use a non-extractable private key where supported, store it only in an origin-scoped secure browser store, and never log key material. Existing enrollment tests use generated test keys and do not prove production browser storage security.
- The signed mandate is scoped consent for A2A task delegation only. It does not authorize payments, TOMAN transfers, contract signatures, government filings, blockchain transactions or binding legal decisions.
- A2A integration credentials, counterpart pinning, HTTPS callback ingress, rate limits, monitoring, production database encryption and independent security review remain deployment gates.

## Required acceptance tests before enabling this flow for users

- Challenge is bound to tenant and owner, expires after five minutes, and cannot be reused.
- Public-key registration rejects wrong-owner, wrong-key, expired, reused and invalid-signature challenges.
- Browser signs the exact canonical bytes shown to the user; changing any task, recipient, skill, mandate field, consent flag or nonce invalidates the signature.
- The server rejects a replayed mandate nonce and a signature from a key other than the currently enrolled owner key.
- A direct MCP call cannot create a delegation or bypass the browser's explicit confirmation.
- Private-key bytes never appear in HTTP requests, MCP messages, logs, telemetry, server storage or test snapshots.
- A remote counterparty rejection, invalid signature or missing required acceptance blocks output and does not imply cancellation succeeded.
