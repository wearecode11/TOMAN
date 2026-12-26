# TOMAN Bridge Relayer

Single-route event watcher and signature relay service. Run one instance for each source-to-destination direction. It does not create validator signatures and does not hold validator private keys.

## What it does

1. Reads `BridgeMessageSent` events from one source bridge.
2. Waits for `MIN_SOURCE_CONFIRMATIONS` in `confirmations` mode, or scans only through the source RPC's `finalized` block tag in `finalized_tag` mode.
3. Reconstructs the exact `BridgeMessage` tuple and checks its message ID against the destination contract.
4. Checks the destination chain ID, canonical/wrapped direction, origin chain ID and configured route peer.
5. Exposes a token-protected API for validator signatures. Each approval must recover to an enabled validator on the destination endpoint and match the destination EIP-712 digest.
6. Relays only after the destination endpoint's signature threshold is met, then waits for `MIN_DESTINATION_CONFIRMATIONS` in `confirmations` mode, or the destination RPC `finalized` tag in `finalized_tag` mode, and rechecks the destination receipt block hash before marking the message relayed. If another account has already executed the message, `processedMessages` is also checked at a safe block with the configured destination confirmation depth before it is treated as complete. The contract repeats signature, peer, expiry, cap and replay checks.

The confirmation threshold is an operator setting, not a light client or consensus proof. The optional `finalized_tag` mode trusts the source RPC's finalized-tag response; it still does not independently verify consensus or prove source-state inclusion. Validators must independently verify the source event, block finality, transaction receipt, route, amount and recipient before signing. Do not treat the relayer's pending queue as a source of truth for signing authorization.

## Install

```sh
cd bridge-relayer
npm install
cp .env.example .env
```

Set source/destination RPCs and chain IDs, origin ID, the exact source/destination bridge addresses, a strong `RELAYER_API_TOKEN` of at least 32 characters, the correct `START_BLOCK`, and chain-appropriate source and destination finality modes (`SOURCE_FINALITY_MODE`, `DESTINATION_FINALITY_MODE`) and confirmation depths (`MIN_SOURCE_CONFIRMATIONS`, `MIN_DESTINATION_CONFIRMATIONS` when using confirmation mode). Optional `SOURCE_FALLBACK_RPC_URLS` and `DESTINATION_FALLBACK_RPC_URLS` accept comma-separated HTTPS read endpoints. When multiple route instances use the same destination EOA, set `RELAYER_WALLET_LOCK_DIR` to the same shared local directory for all of them; the directory must be mounted/shared by those processes. Each candidate is checked for its configured chain ID and matching bridge runtime-bytecode hash before inclusion; failing secondaries are excluded while a failing primary aborts startup. Destination transactions are still broadcast through `DESTINATION_RPC_URL` as the explicitly selected primary write endpoint. Keep `SOURCE_FINALITY_MODE=confirmations` unless the source RPC supports and correctly implements the standard `finalized` block tag; in that case, `finalized_tag` makes the relayer wait for that RPC-reported finalized height. Verify both routes are enabled: the source endpoint's destination-chain route must point to `DESTINATION_BRIDGE_ADDRESS`, and the destination endpoint's source-chain route must point to `SOURCE_BRIDGE_ADDRESS`.

## API

All endpoints except `GET /health` require `Authorization: Bearer <RELAYER_API_TOKEN>`. Mutating endpoints require `Content-Type: application/json`; the server also enforces request/header timeouts and a bounded header count.

- `GET /health`: health, chain IDs, scan cursor, and whether destination transaction signing is enabled.
- `GET /v1/pending`: queued message IDs and signature counts.
- `POST /v1/approvals`: JSON `{"messageId":"0x...","validator":"0x...","signature":"0x..."}`.
- `POST /v1/relay`: JSON `{"messageId":"0x..."}`. Requires a configured dedicated relayer key and at least the destination threshold of valid signatures.
- `POST /v1/requeue`: JSON `{"messageId":"0x..."}`. Operator-only recovery path for a message whose prior destination transaction definitively reverted. It rechecks source block hash/confirmations, message expiry and destination replay status, then returns the message to the finalized queue. It never requeues a transaction whose receipt is still unknown.

A reverted destination transaction is quarantined as `reverted`; it is not automatically retried. Review the revert reason and destination state before explicitly calling `/v1/requeue`.

Before broadcasting a destination relay, the service prepares and signs the exact transaction locally, computes its deterministic transaction hash, and persists the hash in the state journal. Only then does it broadcast the serialized signed transaction. If the RPC response is ambiguous or the process stops immediately after broadcast, the exact hash remains pending and the service reconciles that transaction rather than constructing a replacement. A successful finalized receipt is not enough by itself: the relayer also requires exactly one matching `BridgeMessageExecuted` event emitted by the configured destination bridge and confirms `processedMessages` at the configured safe destination block before marking the message relayed.

Requests that mutate one message (approval, relay and requeue) are serialized per message ID in-process. The service acquires an exclusive state-file lock and, when relay signing is enabled, a second destination-wallet lock keyed by chain ID and relayer address. Route instances using the same destination EOA must set RELAYER_WALLET_LOCK_DIR to the same shared local directory; this serializes wallet nonce preparation/broadcast across those instances when they share the lock filesystem. It is not a distributed lease and does not coordinate hosts or independent container volumes. After an unclean termination, verify the recorded PID/process before removing stale locks.

A source event that cannot be validated or reconciled against the destination contract stops that scan batch before the cursor is advanced. This fail-closed behavior may pause scanning until the RPC/configuration issue is fixed, but it prevents transient destination RPC failures or unexpected event data from being silently skipped.

The process stores a versioned durable JSON cursor and approval queue under `RELAYER_STATE_PATH`. On startup it validates the cursor, message chain/bridge bindings, source block/transaction identities, statuses, route nonce uniqueness, approval uniqueness/signature shape and destination transaction hashes. Legacy unversioned state files are migrated to version 1 in memory and written in the new format on the next save; invalid or unsupported state fails closed and prevents scanning/relaying. A queued event may be persisted before its whole scan batch advances the cursor, so startup validation permits valid pending messages above the last fully committed cursor; the scanner safely replays that block range and de-duplicates by message ID. Back up this file securely; it contains public signatures and message data, not private keys. Run behind a TLS-terminating reverse proxy if exposed outside loopback. Keep the API token in a secret manager.

## Run modes

- Collect-only mode: omit `PRIVATE_KEY`; the process watches source events and accepts signatures but does not submit destination transactions.
- Relay mode: configure a funded, dedicated destination-chain EOA key using a secret manager. The key can only submit the already-approved `completeLock` / `completeBurn` bridge calls through this service; it is not a validator key.
- `npm run once` performs one source scan cycle and exits without opening the HTTP API.

## Important limitations

- Confirmation depth is chain-specific. Configure it conservatively with the chain's published finality model. It does not provide fraud proofs, source-state proofs or a cryptographic light client.
- Validators must not sign until their own independent finality and incident policies pass. The relayer never generates signatures.
- The process is single-route and single-state-file based. State and destination-wallet locks coordinate local processes only when they genuinely share the same local filesystem; they are not HA, leader election or a distributed queue. Checked read-RPC failover improves availability but is not a quorum or independent consensus check.
- Source RPC rollback after a transaction has been relayed remains a bridge-system risk. Production must rely on independently operated validators and a reviewed finality mechanism, not this event watcher alone.
- No production load, reorg, failover or security tests are included in this development pass; final validation is deferred.


## Docker deployment

The service includes a Dockerfile and a hardened Compose example.

```sh
cd bridge-relayer
cp .env.example .env
# Configure RPCs, chain IDs, endpoints and a random RELAYER_API_TOKEN.
docker compose up -d --build
docker compose logs -f
```

Compose binds the API to host loopback only (`127.0.0.1:8790`) and mounts a persistent named volume at `/app/.state`. Put a TLS reverse proxy and authentication/rate limiting in front of it before remote access. The container runs as an unprivileged user with a read-only root filesystem and dropped Linux capabilities. Back up the named state volume; it contains the durable source cursor and signatures. Keep `.env` outside Git.
