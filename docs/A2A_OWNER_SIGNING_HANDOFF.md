# TOMAN A2A owner-signing handoff

**Current provisional public host:** `https://toman.uptobox.online`  
**Owner-key API:** `/v1/integrations/a2a/mandate-keys`  
**MCP challenge tool:** `toman_a2a_owner_key_challenge`  
**MCP delegation handoff tool:** `toman_a2a_handoff_create`  
**Handoff consume API:** `POST /v1/integrations/a2a/handoffs/consume`  
**Handoff result API:** `POST /v1/integrations/a2a/handoffs/:handoffId/result`  
**MCP status tool:** `toman_a2a_handoff_status`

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

## Live partner preflight

Before a real partner is enabled for owner-approved delegation, an authenticated owner can call `GET /v1/integrations/a2a/:id/preflight` with `a2a:read`. This performs an outbound request to the configured remote Agent Card endpoint using the configured bearer credential; it does not submit a task. The response reports only sanitized readiness states and blocker codes, never the credential or raw remote response.

A partner is considered ready only when all of the following are true:

- Its bearer credential is present in the server environment/secret store.
- `mandateAcceptanceRequired=true` and a pinned P-256 counterparty acceptance public key is configured.
- `agentCardSignatureRequired=true` and a pinned Agent Card verification public key is configured; the fetched card signature must verify against that pin.
- The configured endpoint uses HTTPS (except loopback development).
- If callback ingress is configured, it must be HTTPS. Missing callback ingress is a warning and leaves authenticated polling available; invalid callback configuration blocks readiness.

The preflight's successful Agent Card fetch proves endpoint reachability and key-pinned card verification at that moment only. It does not prove that the partner will accept a mandate or execute a task correctly. That requires a separate live, owner-approved test delegation and a valid signed acceptance response bound to its task digest, mandate digest, owner signature digest and one-time challenge.

## First-party portal handoff

- \`AGENT_OWNER_PORTAL_URL\` is an HTTPS environment variable pointing to the deployed first-party Agent UI origin/base path. MCP validates it before creating a handoff.
- For owner-key enrollment, \`toman_a2a_owner_key_challenge\` returns the plain \`#a2a\` workspace URL.
- For delegation, \`toman_a2a_handoff_create\` stores the proposed task and mandate in the encrypted, tenant/owner-scoped server store and returns a URL of the form \`#a2a?handoff=<opaque-token>\`.
- The opaque token contains 256 bits of randomness, is stored only as a SHA-256 digest, expires after three minutes, is bound to the authenticated tenant and owner, and is consumable exactly once. The task and mandate are never placed in the URL.
- The Agent UI removes the fragment token from browser history before sending it in an authenticated POST to \`/v1/integrations/a2a/handoffs/consume\`. The API verifies owner binding and expiry, then atomically records consumption with \`putIfAbsent\`. A second consume or a different owner is rejected.
- The browser fills the review form from the returned payload, but it does not sign or dispatch automatically. The owner must inspect the exact task and mandate and click through the separate review and signing step.
- After a successful remote submission, the browser links the TOMAN delegation ID to the handoff through the authenticated result API. The server verifies that the submitted delegation belongs to the same owner and destination and carries a valid owner-signed mandate before recording the correlation. The owner may edit the proposed task or mandate in TOMAN before signing; the final signed payload, not the original MCP draft, governs the delegation. ChatGPT can poll `toman_a2a_handoff_status` using the non-secret `handoffId`; after submission it returns the TOMAN delegation ID and task view, with remote content explicitly marked untrusted. This is an authenticated polling result channel, not a signed asynchronous callback or unsolicited push into the ChatGPT conversation.
## MCP boundary

The `toman_a2a_owner_key_challenge` MCP tool is deliberately limited to challenge creation. The `toman_a2a_handoff_create` tool only prepares a one-time browser handoff; it cannot sign, approve or dispatch. It does not:
- generate, import, export or store a private key;
- sign a challenge or mandate;
- register a public key;
- submit an A2A task;
- grant the remote agent any execution authority.

MCP does not receive a signature request that it can silently approve. The MCP-to-browser handoff opens the first-party workspace only when `AGENT_OWNER_PORTAL_URL` is configured. The browser confirmation page displays the reviewed task/mandate and requires a direct user gesture before invoking Web Crypto. The MCP tool itself cannot trigger the signature. It must authenticate the same TOMAN account, enforce strict origin/CSRF protections, show the destination and all mandate limits, and return only the signature to the authenticated TOMAN API. Do not implement signing in an iframe controlled by ChatGPT or in a model/tool runtime.

## Operational limitations

- The first-party browser review/signing flow, single-use owner-bound MCP handoff, and authenticated MCP handoff-status polling are implemented. A signed asynchronous callback/deep-link return or unsolicited push into the ChatGPT conversation is not implemented. Production domain configuration and deployment are still required.
- The currently enrolled key is P-256 Web Crypto based and stored as a non-extractable CryptoKey in origin-scoped IndexedDB. Owner-controlled dual-proof key rotation is implemented; the old key is retained locally for revocation of delegations previously signed by it. Device migration, backup/recovery, hardware-wallet support and a separately governed identity-recovery process remain future production gates. Do not promise recovery if browser storage is cleared.
- The first-party browser client must use a non-extractable private key where supported, store it only in an origin-scoped secure browser store, and never log key material. Existing enrollment tests use generated test keys and do not prove production browser storage security.
- The signed mandate is scoped consent for A2A task delegation only. It does not authorize payments, TOMAN transfers, contract signatures, government filings, blockchain transactions or binding legal decisions.
- A2A integration credentials, counterpart pinning, HTTPS callback ingress, rate limits, monitoring, production database encryption and independent security review remain deployment gates.

## Required acceptance tests before enabling this flow for users

- Challenge is bound to tenant and owner, expires after five minutes, and cannot be reused.
- Public-key registration rejects wrong-owner, wrong-key, expired, reused and invalid-signature challenges.
- Browser signs the exact canonical bytes shown to the user; changing any task, recipient, skill, mandate field, consent flag or nonce invalidates the signature.
- The server rejects a replayed mandate nonce and a signature from a key other than the currently enrolled owner key.
- A direct MCP call cannot create a delegation or bypass the browser's explicit confirmation.
- A handoff token can be consumed once only, is not accepted by another tenant/owner, and its result correlation rejects a delegation from another owner, destination or without an owner-signed mandate.
- The MCP handoff-status tool exposes only the matching owner's correlated delegation and marks remote task content as untrusted.
- Private-key bytes never appear in HTTP requests, MCP messages, logs, telemetry, server storage or test snapshots.
- A remote counterparty rejection, invalid signature or missing required acceptance blocks output and does not imply cancellation succeeded.


## Outbound transport timeout and retry safety

The outbound A2A JSON-RPC transport is same-origin pinned to the configured partner URL, injects the configured bearer credential only for that origin, rejects redirects, and now applies a 30-second request deadline. Caller cancellation is combined with the deadline; deadline expiry is surfaced as `REMOTE_A2A_REQUEST_TIMEOUT` rather than being silently retried.

**Do not automatically retry `SendMessage` after a timeout or connection loss.** The remote agent may have accepted the message before the response was lost. TOMAN now persists an owner/tenant-scoped submission-attempt journal keyed by the one-time mandate nonce, including a stable A2A message ID, task/mandate digests, and the states `submission_unknown`, `remote_responded` and `submitted`. A timeout records the ambiguous outcome and returns the attempt ID; the owner can inspect it through `GET /v1/integrations/a2a/submission-attempts/:attemptId`. A second submission with the same signed mandate is rejected locally, so TOMAN does not blindly duplicate the task.

This journal provides durable local visibility, not exactly-once delivery. A crash after the remote agent accepts a message but before TOMAN records its response remains ambiguous unless the partner supports lookup/deduplication by the stable message ID. The current protocol deliberately does not retry that request automatically. A production partner contract must define message-ID idempotency or a remote reconciliation lookup before automatic recovery can be enabled.

The transport and journal tests cover same-origin enforcement, bearer injection, redirect rejection, timeout classification, persisted ambiguous outcomes and replay denial. They use a controlled test transport and do not claim a live partner connection or production network test.

## Owner signing-key rotation

The browser must generate a new non-extractable P-256 keypair locally before requesting rotation. It sends only the proposed public JWK to `POST /v1/integrations/a2a/mandate-keys/rotate/challenge`. The returned canonical message is bound to the authenticated tenant and owner, the currently enrolled key ID, a fresh challenge nonce, a five-minute expiry and the exact proposed public JWK. The browser signs this exact message twice: once with the currently enrolled private key and once with the proposed private key. It submits the two base64url ECDSA signatures and challenge ID to `POST /v1/integrations/a2a/mandate-keys/rotate`.

The server verifies both proofs, re-reads the active key and invokes an atomic store operation that locks/compares the old key ID, replaces the encrypted public JWK and writes the audit event in one transaction. Only one concurrent rotation can win. Replayed or expired challenges fail closed. The old key is no longer accepted for new mandates after rotation; existing delegations remain bound to their historical mandate signatures. The private key never leaves the browser.

This procedure requires possession of the old private key and is therefore not account recovery. If the old key is lost, there is intentionally no server-side bypass. Recovery, cross-device synchronization and a separately governed identity-proofing process remain future production gates.
