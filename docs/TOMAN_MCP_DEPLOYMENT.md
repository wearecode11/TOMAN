# TOMAN public MCP deployment runbook

**Current provisional host:** `toman.uptobox.online`  
**MCP resource URL:** `https://toman.uptobox.online/mcp`  
**A2A base URL:** `https://toman.uptobox.online`

This hostname is a configuration choice, not proof that DNS, TLS, hosting, OAuth or the MCP endpoint is live. Keep the hostname in deployment environment variables; do not hard-code it into application logic.

## 1. DNS and TLS gate

Before enabling production MCP:

1. Confirm control of the `uptobox.online` DNS zone and create the DNS record required by the selected hosting provider. Use the exact target/records supplied by that provider; this runbook intentionally does not guess an IP address or CNAME target.
2. Wait until public DNS resolves consistently from independent resolvers.
3. Issue and validate a publicly trusted TLS certificate for `toman.uptobox.online`.
4. Verify the certificate chain, hostname SAN, validity dates and automatic renewal.
5. Ensure the public ingress terminates TLS and forwards requests to the Agent Platform service over a trusted private network.

Do not expose the development bearer token, development in-memory store or an unauthenticated MCP route to the public internet.

## 2. Required service configuration

Set the public host consistently:

```dotenv
NODE_ENV=production
AGENT_PUBLIC_BASE_URL=https://toman.uptobox.online
AGENT_OWNER_PORTAL_URL=https://toman.uptobox.online
AGENT_MCP_RESOURCE_URL=https://toman.uptobox.online/mcp
AGENT_TOKEN_AUDIENCE=https://toman.uptobox.online/mcp
AGENT_TOKEN_ISSUER=https://<REAL-IDP-ISSUER>/
AGENT_JWKS_URL=https://<REAL-IDP-HOST>/.well-known/jwks.json
AGENT_OAUTH_METADATA_JSON=<EXACT-PUBLISHED-AUTHORIZATION-SERVER-METADATA-JSON>
AGENT_DATABASE_URL=<POSTGRESQL-CONNECTION-STRING>
AGENT_DATA_ENCRYPTION_KEY=<32-BYTE-HEX-SECRET-FROM-SECRET-MANAGER>
AGENT_WORKER_ENABLED=false
```

`AGENT_OWNER_PORTAL_URL` is the first-party browser workspace base URL. The MCP owner-key challenge tool returns the plain `#a2a` route. The `toman_a2a_handoff_create` tool returns `#a2a?handoff=<opaque-token>`; the 256-bit token is a one-time, three-minute navigation credential, stored only as a SHA-256 digest and bound to the authenticated tenant/owner. The fragment contains no task text or mandate. The Agent UI removes the token from browser history and consumes it through an authenticated POST; the task and mandate are returned only to the authenticated TOMAN page. The deployed Agent UI must serve the `#a2a` route on this origin. Keep this value on the same verified HTTPS origin as the authenticated TOMAN workspace.

The issuer, JWKS URL and OAuth metadata must come from the selected real Identity Provider. The metadata must advertise PKCE `S256`, supported token-endpoint client authentication and CIMD, DCR, or an explicitly pre-registered ChatGPT client. The authorization server must preserve the MCP `resource` parameter and issue tokens whose `aud` is exactly `https://toman.uptobox.online/mcp`. Do not use the placeholder values above.

The server currently verifies the same issuer/JWKS/audience for MCP and REST authentication. Grant scopes per user and least privilege; do not give `commerce:execute` or `a2a:delegate` to users by default.

## 3. Ingress and route requirements

- Forward `POST`, `GET` and `DELETE` as required by the Streamable HTTP MCP transport; do not rewrite `/mcp` to a different resource path.
- Preserve the original HTTPS host and request path.
- Do not cache authenticated MCP responses.
- Disable response buffering for streaming responses where the hosting proxy requires it.
- Apply request/body size limits and rate limits at ingress as well as in the application.
- Do not trust arbitrary client-supplied identity headers. Authentication is by validated bearer token.
- Keep `/.well-known/oauth-protected-resource/mcp` reachable for protected-resource metadata discovery.
- Keep the Agent Platform health endpoint private or expose only a deliberately sanitized health check.

## 4. ChatGPT client registration

1. Configure the chosen Identity Provider for the ChatGPT OAuth client flow supported by the target ChatGPT workspace.
2. Register the exact callback URI presented by ChatGPT during connector setup. Do not guess or copy a callback URI from another environment.
3. Ensure the IdP supports the registration mode advertised by its metadata (CIMD, DCR, or administrator-preconfigured client).
4. Add `https://toman.uptobox.online/mcp` in the ChatGPT Apps/Connectors interface available to the account/workspace.
5. Complete OAuth consent with a test account that has only read and draft scopes.
6. Verify `tools/list`, profile retrieval, chat and draft-only operations before granting additional scopes.

## 5. Production acceptance tests

The deployment is not accepted until all checks pass:

- [ ] DNS resolves to the intended hosting ingress.
- [ ] HTTPS certificate validates for `toman.uptobox.online`.
- [ ] `GET /.well-known/oauth-protected-resource/mcp` returns correct metadata.
- [ ] Unauthenticated `POST /mcp` is rejected with a correct bearer challenge.
- [ ] OAuth authorization uses PKCE S256 and the exact MCP resource.
- [ ] Access tokens contain the configured issuer, exact audience, expiry and granted scopes.
- [ ] Cross-tenant and insufficient-scope requests are rejected.
- [ ] PostgreSQL persistence and encryption are enabled; development memory storage is not used.
- [ ] Logs redact bearer tokens, signatures, private data and secrets.
- [ ] MCP purchase requests create pending approvals only; no merchant action or payment occurs.
- [ ] No execution worker is enabled until an independently reviewed executor is registered.
- [ ] External security review and operational rollback procedures are complete.

## 6. Domain replacement later

When a permanent domain is selected, update these values together:

- `AGENT_PUBLIC_BASE_URL`
- `AGENT_MCP_RESOURCE_URL`
- `AGENT_TOKEN_AUDIENCE`
- the OAuth resource/audience configuration at the Identity Provider
- DNS, TLS certificate and ChatGPT connector URL

Then repeat OAuth discovery, authorization, token-audience and MCP integration tests. Do not silently accept both old and new audiences during migration; use a deliberate, time-bounded migration plan and retire the old host after clients have moved.

## 7. Current operational boundary

This repository contains the MCP protocol server and OAuth resource validation. It does not provision DNS, issue TLS certificates, create an Identity Provider, register a ChatGPT client, deploy the service or connect real merchants/payment processors. Purchase tools remain approval-only until a real quote/inventory path and a separately reviewed server-side executor are implemented and enabled.
