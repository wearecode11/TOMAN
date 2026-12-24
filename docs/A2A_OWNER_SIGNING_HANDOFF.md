# TOMAN A2A owner-signing handoff

**Current provisional public host:** `https://toman.uptobox.online`  
**Owner-key API:** `/v1/integrations/a2a/mandate-keys`  
**MCP challenge tool:** `toman_a2a_owner_key_challenge`

## Security objective

ChatGPT and other MCP clients may help prepare and explain an A2A delegation, but they must never possess or use the owner's private signing key. The cryptographic boundary remains the authenticated TOMAN first-party browser client (or a future hardware-wallet signer).

## Implemented flow

1. The user authenticates to TOMAN with the normal OAuth-backed account.
2. ChatGPT may call `toman_a2a_owner_key_status` to inspect enrollment status.
3. If no key is enrolled, ChatGPT may call `toman_a2a_owner_key_challenge`. The server creates a random, five-minute, tenant/owner-bound challenge and writes an audit event. The MCP result contains the challenge ID, exact message and expiry. If `AGENT_OWNER_PORTAL_URL` is configured, it also returns the first-party portal URL ending in `#a2a`; this fragment carries no task, token, challenge secret or mandate payload.
4. The user opens the authenticated TOMAN first-party browser workspace (direct handoff route: `#a2a`). The enrollment screen shows the exact challenge and expiry in a separate browser confirmation before generating the P-256 key. The browser signs the challenge with Web Crypto. The private key is non-extractable and is stored in origin-scoped IndexedDB; it is not uploaded.
5. The browser submits the public P-256 JWK and proof signature to `POST /v1/integrations/a2a/mandate-keys/register`. The server verifies proof of possession, binds the key to the authenticated tenant and owner, and permits only one active enrollment through `putIfAbsent`.
6. Before a delegation, the user first submits the form for review. TOMAN then displays a separate review panel with the exact destination URL, task text, purpose, data classes, allowed outputs, expiry and output cap. Inputs are locked while this review is active; the user must perform a second, explicit click to sign and send. The browser reuses the exact reviewed task and mandate values when constructing the canonical `TOMAN-A2A-MANDATE-V1` message and signing locally.
7. The browser sends the exact mandate, nonce, key ID and signature to `POST /v1/integrations/a2a/:id/tasks`. The server independently reconstructs the canonical payload, checks owner/key binding, validates the signature and reserves the nonce with `putIfAbsent` before contacting the remote agent. A repeated nonce is rejected.
8. If the remote agent is configured for bilateral acceptance, its pinned public key and signed response are verified before output is trusted or exposed. Remote output remains untrusted content.

## First-party portal handoff

- `AGENT_OWNER_PORTAL_URL` is an optional HTTPS environment variable pointing to the deployed first-party Agent UI origin/base path. The MCP challenge tool validates it and returns a `#a2a` URL.
- The Agent UI opens the A2A workspace when loaded directly with `#a2a`, after the normal authenticated workspace bootstrap.
- The URL fragment is only a navigation hint. No access token, task content, mandate, challenge message or private data is put in the URL. OAuth/session authentication remains required.
- This is a one-way navigation handoff. A signed callback/deep-link return channel from TOMAN to ChatGPT is not implemented; ChatGPT can query the task status later through the authenticated MCP status/list tools.

## MCP boundary

The new `toman_a2a_owner_key_challenge` MCP tool is deliberately limited to challenge creation. It does not:
- generate, import, export or store a private key;
- sign a challenge or mandate;
- register a public key;
- submit an A2A task;
- grant the remote agent any execution authority.

MCP does not receive a signature request that it can silently approve. The MCP-to-browser handoff opens the first-party workspace only when `AGENT_OWNER_PORTAL_URL` is configured. The browser confirmation page displays the reviewed task/mandate and requires a direct user gesture before invoking Web Crypto. The MCP tool itself cannot trigger the signature. It must authenticate the same TOMAN account, enforce strict origin/CSRF protections, show the destination and all mandate limits, and return only the signature to the authenticated TOMAN API. Do not implement signing in an iframe controlled by ChatGPT or in a model/tool runtime.

## Operational limitations

- The first-party browser review/signing flow and navigation handoff route are implemented. A signed callback/deep-link return to ChatGPT is not implemented; the client must read the result through the authenticated A2A task status/list tools. Production domain configuration and deployment are still required.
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
