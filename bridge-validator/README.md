# TOMAN Bridge Validator

A standalone, single-route validator daemon for the canonical TOMAN bridge. It watches source-chain events, validates exact transaction receipts and events, applies an independent finality policy, checks both bridge endpoints and route peers, requests a destination-domain EIP-712 signature from an external signer, persists the approval, and submits it to the companion bridge-relayer API.

The validator process never loads a validator private key and never submits a bridge transaction.

## Trust boundary

The service performs RPC-backed verification. It checks actual RPC chain IDs and matching bridge runtime-code hashes across configured fallback RPCs; canonical direction, origin chain, enabled source/destination peers and destination validator membership; message IDs derived independently by both bridge endpoints; exact source transaction hash, successful receipt, block identity and exactly one matching BridgeMessageSent event; source confirmation depth or source RPC finalized tag, with block-hash rechecks before and after the external signer request; consumed route nonce, processed-message state, per-transfer caps and remaining destination daily capacity; local EIP-712 digest equality with bridgeMessageDigest and recovery of the external signature to VALIDATOR_ADDRESS.

A confirmation count or RPC finalized tag is not a cryptographic consensus proof. The service does not implement a light client or source-state proof verifier. Independent validators must use independently operated RPC infrastructure, separate key custody, chain-specific finality policies and independent incident monitoring.

## External signer protocol

Configure SIGNER_URL and SIGNER_BEARER_TOKEN to a trusted HTTPS signer gateway. The validator sends an authenticated JSON POST to SIGNER_PATH (default /v1/sign-typed-data) only after its own source-event and finality checks.

The request contains validator, domain, types, primaryType and message. The message carries the exact bridge fields, with integer values encoded as decimal strings. The signer must return JSON containing a 65-byte recoverable ECDSA signature in a signature field. The validator computes the EIP-712 digest locally, compares it with the destination contract, and recovers the signer from the returned signature.

The signer gateway itself must enforce key policy, validator identity, request authorization, audit logging, rate limits and secure key custody. This repository does not include a KMS/HSM implementation or claim that a signer provider is connected. Never put a private key, seed phrase or raw signing secret in .env, Docker build arguments, the repository or this validator process.

## Configure and run

    cd bridge-validator
    npm install
    cp .env.example .env
    # Configure the RPCs, chain IDs, exact bridge peers, validator address,
    # independent signer gateway, relayer URL/token and reviewed START_BLOCK.
    npm start

Run one process for each validator identity and source-to-destination direction. SOURCE_CHAIN_ID and DESTINATION_CHAIN_ID must differ; ORIGIN_CHAIN_ID must be one of them. LOCK_AND_MINT must originate on the canonical chain. BURN_AND_RELEASE must travel from a wrapped chain back to the canonical chain.

The process refuses startup unless both bridge endpoints have runtime bytecode, RPC chain IDs match, fallback RPCs return matching bytecode hashes, canonical/origin settings match, peer routes are enabled symmetrically, the destination quorum is valid, and this validator is enabled on the destination bridge.

START_BLOCK must be the reviewed source deployment or route activation block. A wrong cursor can omit historical messages or trigger an unnecessary old scan. Use a fresh dedicated state volume for the first run.

## Processing and recovery

- confirmations mode scans only through head minus MIN_SOURCE_CONFIRMATIONS plus one; finalized_tag mode scans only through the source RPC's finalized block.
- The source event is reconstructed and reconciled with the exact successful receipt, block hash, event fields and message ID from both endpoints before a signature request.
- Messages are checked against both route peers, the destination's consumed nonce and processed-message mappings, the per-transfer route cap and the current daily limit.
- Messages blocked by the destination daily cap are retained and retried after the next UTC day boundary while still valid. Messages above the configured route transfer cap remain unsigned in the deferred queue and are retried after `POLICY_RETRY_MS` (default five minutes), allowing a later governance cap change to unblock them. Expired, already-processed and nonce-consumed messages are terminal policy outcomes without a signature.
- Transient RPC, receipt, signer or destination-read failures for a well-formed event are journaled as verification_pending with bounded exponential backoff. They remain unsigned; retries repeat the entire receipt/event/finality/route/replay/capacity/signature verification sequence before any signing request can succeed.
- Each signature is written atomically to the versioned journal before POST /v1/approvals is sent to the relayer. An unavailable relayer causes bounded exponential retry of the same persisted signature; the relayer treats an identical repeated approval idempotently.
- The scan cursor advances only after every event in the block range has either reached a terminal policy state or has been durably journaled as signed/deferred/verification_pending. Malformed event data, a nonce collision, or a journal-write failure stops that scan batch and preserves the last committed cursor.

## State, API and Docker

The state file is bound to source/destination/origin chain IDs, bridge addresses, validator address, bridge runtime code hashes and finality settings. Invalid or mismatched state fails closed. An exclusive local lock prevents two local processes using the same state file; it is not a distributed lease and must not be shared across hosts or network filesystems. After a crash, inspect the lock PID before removing a stale lock.

- GET /health exposes minimal unauthenticated liveness.
- GET /v1/status requires Authorization: Bearer VALIDATOR_API_TOKEN and returns queue counts (including verification_pending) and the committed cursor. It does not expose signatures or secrets.
- The default bind is 127.0.0.1. Use TLS, authentication and rate limits before any remote exposure.

Docker Compose uses a persistent state volume, non-root execution, a read-only root filesystem, dropped Linux capabilities and a host-loopback-only port:

    cd bridge-validator
    cp .env.example .env
    docker compose up -d --build
    docker compose logs -f

The signer gateway and relayer must be reachable from the container network. Configure container-reachable URLs; localhost inside the validator container refers to that container, not the Docker host.

## Commands and limitations

- npm start: continuous validator daemon and local status API.
- npm run once: one scan/retry cycle and exit without starting the status API.
- npm run check: JavaScript syntax check; not run during this coding pass.

This is a single-route, single-process development foundation. It is not HA, does not elect leaders across hosts, does not produce cryptographic source proofs, and does not bundle a signer/KMS/HSM. Signatures are ECDSA EOA only; ERC-1271 and native threshold signatures are not supported by this bridge version. Independent operator infrastructure, signer/key ceremony, cross-chain recovery, load/reorg/failover tests and third-party security audit remain production gates. Keep bridge routes disabled and do not move real TOMAN until those gates are closed.