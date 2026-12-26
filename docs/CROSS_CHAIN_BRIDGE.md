# Stage 9 — Cross-chain Bridge

## Implementation status

The repository now contains the first contract-level bridge implementation:

- `src/bridge/TomanBridge.sol`: canonical lock / wrapped mint and wrapped burn / canonical release endpoint.
- `src/bridge/TomanWrappedToken.sol`: destination-chain ERC-20 whose bridge mint authority is configured exactly once.
- The bridge uses a destination-endpoint EIP-712 domain, a configurable minimum-3 validator quorum, sorted ECDSA signatures, route/peer allowlists, per-transfer and per-chain daily caps, seven-day message expiry, outbound nonces, and destination-side replay protection.
- A bridge endpoint has a bounded emergency pause role and a governance-only unpause role. Peer, cap, validator and quorum changes are governance-admin operations and should be owned by the TOMAN dual-chamber Timelock.

This is an implementation foundation, **not a live bridge**. A single-route watcher/relayer exists under `bridge-relayer/`, and an initial independent validator daemon exists under `bridge-validator/`. The validator daemon verifies source receipts/events and its configured finality policy, then calls a separately operated signer gateway; it does not contain private keys or implement a KMS/HSM provider. There is still no cryptographic light client, source-state proof verifier, independent production signer/key ceremony, multi-chain deployment automation, HA relay queue or independent audit. Do not configure production peers or move real TOMAN until those gates are closed.

## Message lifecycle

### Canonical TOMAN → destination wrapped TOMAN

1. Deploy the canonical `TomanBridge` on the TOMAN origin chain with `canonicalMode=true`, the canonical TOMAN token, the canonical chain ID, and the validator set.
2. Deploy `TomanWrappedToken` on a supported destination chain; deploy that chain's `TomanBridge` with `canonicalMode=false`, the wrapped token and the same origin chain ID; configure the wrapped token's one-time bridge address.
3. Through governance, configure each endpoint's exact peer address, maximum single transfer and daily transfer cap. Keep the route disabled until both sides have been verified.
4. A holder approves the canonical bridge and calls `lockTo(destinationChainId, recipient, amount)`. The contract takes the exact TOMAN amount and emits the complete message payload. Canonical TOMAN is held in the vault and counted in `totalLocked`.
5. Validators independently observe and verify the source receipt/event, block hash, source and destination peer routes, and their own chain-finality policy using the Bridge SDK's `verifySourceMessage` / `signVerifiedSourceMessage` helper, then sign `bridgeMessageDigest(message)` using the destination endpoint address and chain as the EIP-712 domain.
6. Anyone submits the payload and signatures to `completeLock` on the destination endpoint. The contract checks the configured source peer, origin/destination chains, expiry, transfer limits, validator quorum and replay status before minting the exact wrapped amount.

### Destination wrapped TOMAN → canonical TOMAN

1. A wrapped-token holder calls `burnToOrigin(recipient, amount)`; the bridge takes and burns the exact wrapped amount and emits a `BURN_AND_RELEASE` message.
2. Validators independently verify the destination burn receipt/event, both peer routes and their own chain-finality policy with the Bridge SDK helper, then sign the digest for the canonical endpoint.
3. Anyone submits the message and signatures to `completeBurn` on the canonical endpoint. It checks the configured destination peer, the original chain and bridge, expiry, route caps, quorum, replay status and available locked balance before releasing canonical TOMAN.

Message signatures are destination-specific. Validators must not sign until their own independent finality policy has elapsed. The contract's signature quorum is an authorization layer; it is **not** a substitute for source-chain finality proofs or an independent light client.

## Security boundaries and remaining implementation

- The canonical token remains the only canonical TOMAN asset. Wrapped TOMAN is a separate ERC-20 representation and must never be treated as reserve backing, canonical governance voting weight, or independently issued TOMAN.
- The bridge never calls `IssuanceController` and cannot mint canonical TOMAN. Canonical supply is locked before a wrapped representation can be minted.
- Wrapped mint authority is a one-time bridge binding. The wrapped token deliberately exposes no public `burn` or `burnFrom`; only the configured bridge can burn its escrowed balance after `burnToOrigin` emits the return message. The bridge has no generic withdrawal, arbitrary-call or emergency asset-sweep function.
- Messages bind action, origin/source/destination chain IDs, both bridge addresses, sender, recipient, amount, nonce and expiry. Destination endpoint replay protection is keyed by both the full message and the source/destination peer nonce.
- Validator signatures are ECDSA EOA signatures and are required in strictly ascending signer-address order. The SDK's verified-signing workflow checks the exact source event and receipt, checks actual RPC chain IDs, verifies destination route capacity including the remaining daily limit, and can request EIP-712 signatures from an injected external signer. The new bridge-validator daemon automates observation, verification and approval submission but delegates key custody/signing to an external signer endpoint. It remains RPC-based and does not replace a cryptographic light client or independent consensus/finality rules. No KMS/HSM adapter is included. ERC-1271 validator contracts are not supported in this version.
- Daily limits are enforced independently on each endpoint. They are defense-in-depth limits, not a globally synchronized cross-chain quota.
- A governance peer rotation can strand messages signed for a previous peer. Route changes must be planned with a drain window and outstanding-message reconciliation.
- Emergency pause stops new locks, burns and message completions on that endpoint. Pausing one endpoint does not automatically pause its counterpart.
- The validator daemon performs RPC-backed source receipt/event/finality checks, but the system still does not cryptographically prove source-chain finality, canonical event inclusion, or source reorg safety independently of its RPC providers. Validator independence, key custody, destination-chain security and safe recovery require separately operated validators, a reviewed light-client/proof-verifier, threshold key management, independent monitoring, incident response and tested recovery procedures.
- No bridge fee, relayer marketplace, automatic relayer reimbursement, message batching, optimistic challenge window, fraud-proof system, or multi-hop routing is implemented.
- Standalone Foundry deployment scripts deploy the wrapped token and one bridge endpoint per selected chain. `bridge-sdk/` provides EIP-712 validation/signing and direct quorum submission; `bridge-validator/` independently watches a route, checks source receipts/finality, requests a signature from an external signer, persists it and posts the approval to the relayer; `bridge-relayer/` queues source events, verifies submitted approvals and relays after quorum. The MetaMask preflight UI still does not automate multi-chain endpoint deployments, one-time wrapper binding, route/peer configuration or cross-chain verification.
- Foundry fuzz/invariant tests, fork tests, independent security audit and live-chain integration tests are intentionally deferred to the final validation stage, as requested for this development pass.

## Deployment checklist (not a production approval)

- Confirm canonical TOMAN chain ID and destination chain IDs from authoritative network configuration.
- Independently verify canonical token, wrapped token and both bridge bytecodes on each chain.
- Transfer each endpoint's `DEFAULT_ADMIN_ROLE` to the dual-chamber Timelock and its `PAUSER_ROLE` to the designated emergency authority.
- Set validators and peer addresses only after an operational identity/key ceremony; keep all routes disabled until both endpoints match.
- Set conservative caps and verify the cap units are TOMAN base units (18 decimals).
- Configure the wrapped token bridge exactly once, then verify the stored bridge address.
- Configure chain-appropriate source confirmation depth and validator finality policies; the relayer depth alone is not consensus proof.
- Run the Stage 9 Foundry and fork/invariant suites and obtain independent contract/security review before moving real assets.

## Deployment scripts

The repository includes two separate Foundry scripts:

- `script/DeployTomanWrappedToken.s.sol` deploys the destination-chain wrapper with its one-time configurator set to the destination governance Timelock.
- `script/DeployTomanBridge.s.sol` deploys one endpoint on the currently selected chain. Run it once on the canonical chain with `BRIDGE_CANONICAL_MODE=true`, and once per destination chain with `BRIDGE_CANONICAL_MODE=false`.

Use `.env.example` as the variable-name template. The canonical deployment must use the canonical TOMAN token as `BRIDGE_ASSET`; the destination deployment must use the corresponding wrapped token. `EXPECTED_CHAIN_ID` must match the selected RPC. The validator set is five distinct EOA addresses with a configured threshold from three through five. Never put validator private keys in the repository or deployment frontend.

After both endpoints are independently deployed and verified, governance must perform the one-time wrapped-token `configureBridge(destinationBridge)` call and configure the exact peer address, transfer cap and daily cap on **both** endpoints. Keep both routes disabled until that two-sided configuration has been checked against the deployment manifests. These scripts do not configure a route, set validator keys, submit attestations, or deploy a relayer. The source-chain finality process and validator operations remain independent production work.


## Relayer service deployment

`bridge-relayer/` is a single-route event watcher and optional relay API. It validates both RPC chain IDs, checks both configured bridge endpoints, waits for an operator-selected source confirmation depth or source RPC `finalized` tag, and separately gates destination receipts using either a confirmation depth or destination RPC `finalized` tag, cross-checks the event message ID against the destination contract, and rechecks the source block hash/finality status, successful transaction receipt and exact event fields before accepting validator approvals and relaying. It never creates validator signatures.

Run it with Docker Compose using the supplied `.env.example`. Compose binds only to host loopback and persists the state journal in a named volume. The relayer acquires an exclusive local state-file lock and, when relay signing is enabled, an exclusive destination-wallet lock keyed by chain ID and account. Separate route instances using the same destination EOA must configure RELAYER_WALLET_LOCK_DIR to the same shared local directory. These locks coordinate local processes only and are not a distributed lease. Before a destination transaction is broadcast, the service prepares and signs it locally, computes its deterministic transaction hash and persists that hash. Wallet transaction preparation/broadcast is serialized within the process to avoid competing nonces. A destination transaction is marked `relayed` only after the configured destination finality policy and canonical block-hash recheck, exactly one matching `BridgeMessageExecuted` event from the configured bridge, and the message's `processedMessages` state at the safe destination block. A transaction that reverts at that depth is quarantined; an operator must inspect it and explicitly use `POST /v1/requeue` (or `TomanBridgeSdk.requeueRelayerMessage`) before retrying. This prevents blind retry loops.

Neither confirmation-depth mode nor RPC `finalized_tag` mode provides an independent proof of consensus finality, inclusion, or canonical state. Finalized-tag mode trusts the relevant source or destination RPC's finalized-tag implementation. Source validators must independently apply the chain's finality policy and validate sender, recipient, amount, source bridge and destination route before signing. Production still requires independently operated validators, a reviewed finality mechanism, an HA queue/relayer, independent RPC/consensus monitoring, incident response and an external audit.


## Validator service deployment

The independent single-route validator daemon lives in bridge-validator/. It requires an enabled VALIDATOR_ADDRESS on the destination bridge, both RPC endpoints, exact source/destination bridge addresses, the canonical origin chain, a reviewed START_BLOCK, and an independent source finality policy. On startup it checks RPC chain IDs, bridge bytecode fingerprints across fallback endpoints, canonical direction, symmetric enabled peers, quorum threshold and validator membership.

The daemon reconstructs BridgeMessage from the source event, verifies the successful source transaction receipt and exact event, confirms source finality and block-hash stability, compares source/destination message IDs, checks route caps, destination replay/nonce state and daily capacity, then checks the destination EIP-712 digest. Only then does it request a signature from the external signer and recover the result to the configured validator address. It rechecks source block identity, validator membership, route peers, replay state and finality after the signer response. The signed approval is atomically persisted before it is sent to the relayer.

The signer gateway contract is an HTTPS POST to SIGNER_PATH with a bearer token. The request contains validator, domain, types, primaryType and the exact message fields (integer values encoded as decimal strings). It must return JSON containing one 65-byte recoverable ECDSA signature. The validator computes the EIP-712 digest locally and verifies recovered signer identity. The repository does not include a signer gateway, KMS/HSM client, key ceremony or validator private key.

Run one validator process per validator identity and per source-to-destination direction. Each validator must have independent signing custody and independent RPC/finality policy; copying one state volume, signer key or RPC provider across a quorum does not create validator independence. The state lock protects only concurrent local processes sharing one local volume, not distributed hosts. See bridge-validator/README.md for the environment contract, Docker deployment, status API and remaining trust boundaries.

This daemon is an operational software foundation only. Confirmation counts and RPC finalized tags are RPC-trusted observations, not cryptographic source-state proofs. Keep production routes disabled until independent validators, signer custody, finality design, incident response, multi-chain recovery and third-party security review are complete.
