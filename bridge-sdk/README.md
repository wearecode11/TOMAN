# TOMAN Bridge SDK

Repository-local TypeScript/viem helper for the TOMAN bridge endpoints. It supports canonical lock requests, wrapped burn requests, destination-domain EIP-712 validator signing, sorted quorum submission and on-chain route/message reads.

## What it does not do

The SDK is not a relayer, light client, cryptographic proof verifier, validator service, production finality watcher or key-management system. Its source verification helper validates RPC responses and does not prove consensus finality, canonical inclusion or source-state correctness independently of the supplied RPC. It does not decide when a source-chain event is final. A validator must independently inspect the source-chain event, confirm the expected source bridge/chain and amount, apply its finality and incident policies, and only then sign the exact message for the destination endpoint. Never sign a message supplied by an untrusted caller without this independent verification.

The repository also includes bridge-validator/, a separate single-route daemon for continuous event observation, source receipt/finality checks, external signer calls, durable signature storage and submission to bridge-relayer/. The daemon does not contain private keys and is not a KMS/HSM implementation or light client. See bridge-validator/README.md.

## Initialization

```ts
import { createPublicClient, createWalletClient, custom, http } from "viem";
import { TomanBridgeSdk } from "./src/index.ts";

const chain = {
  id: 505,
  name: "DotOne Smart Chain",
  nativeCurrency: { name: "DOTO", symbol: "DOTO", decimals: 18 },
  rpcUrls: { default: { http: [process.env.DOTONE_RPC_URL!] } }
};
const publicClient = createPublicClient({ chain, transport: http(process.env.DOTONE_RPC_URL!) });
const walletClient = createWalletClient({ chain, transport: custom(window.ethereum) });
const bridge = new TomanBridgeSdk({
  publicClient,
  walletClient,
  chainId: 505,
  bridge: process.env.TOMAN_BRIDGE_ENDPOINT as `0x${string}`
});
```

## Lifecycle

- Origin-side users approve canonical TOMAN and call `lockTo(destinationChainId, recipient, amount)`.
- Destination validators verify the finalized `BridgeMessageSent` source event off-chain and construct the exact `BridgeMessage`.
- Each validator independently verifies the source event/receipt and finality policy using `verifySourceMessage(message, sourceClient, eventReference, policy)`, then calls `signVerifiedSourceMessage(...)` with its configured WalletClient, or `signVerifiedSourceMessageWithSigner(...)` with an injected KMS/HSM signer adapter. The SDK may be initialized without a WalletClient for read-only validation and external signing; a WalletClient is still required for direct transaction submission. The helper reconciles the exact event, transaction receipt, source/destination route peers, both endpoint message IDs, chain direction, destination per-transfer and remaining daily capacity, and either a minimum confirmation count or the RPC `finalized` tag. The external signer callback receives the destination-domain EIP-712 payload, and the SDK verifies that its recoverable signature matches the declared, currently enabled validator address. The SDK verifies the actual PublicClient RPC chain ID (and WalletClient RPC chain ID when configured), then compares the local EIP-712 digest with `bridgeMessageDigest(message)` on the destination endpoint.
- A relayer or any account collects the distinct validator approvals and calls `completeLock(message, approvals)` on the wrapped-token endpoint.
- Returning users approve wrapped TOMAN and call `burnToOrigin(recipient, amount)`; validators attest to the finalized burn message, then any account calls `completeBurn(message, approvals)` on the canonical endpoint.

The SDK sorts signatures by the numeric EVM address value (matching Solidity's ascending `address` comparison) and checks uniqueness, enabled validator status, signature recovery and digest equality before submitting. The contract repeats quorum and replay checks on-chain.

## Operations

- Use `readRoute(chainId)` and `readEndpoint()` before accepting a transfer. `lockTo` and `burnToOrigin` also preflight the enabled peer route, per-transfer cap and remaining daily capacity before submitting; the Solidity endpoint repeats all limits atomically.
- Use `getSentMessages(fromBlock, toBlock?)` to retrieve source events for an external indexer.
- Use `isProcessed(messageId)` to check a destination message replay status.
- Amounts are raw TOMAN base units (18 decimals); use bigint only.
- Validator keys must remain in separate secure signer infrastructure, preferably KMS/HSM or threshold signing. The injected `BridgeExternalSigner` interface is a provider-neutral integration point, not a built-in KMS connector; its adapter must perform the provider-specific signing and return a 65-byte recoverable signature. This SDK signs through the connected WalletClient only for development/integration.
- This SDK is not type-checked or tested in this development pass; validation is deferred to the final testing stage.


## Relayer API integration

The SDK exposes server-side helpers for the companion relayer:
- `relayerHealth(baseUrl)`
- `listRelayerPending(baseUrl, apiToken)`
- `submitApprovalToRelayer(baseUrl, apiToken, messageId, approval)`
- `requestRelayerTransaction(baseUrl, apiToken, messageId)`
- `requeueRelayerMessage(baseUrl, apiToken, messageId)` — operator recovery only after reviewing a destination transaction that has definitively reverted.

The approval helper checks signature recovery and validator membership before posting. The relayer independently verifies them against its destination RPC. Keep the bearer token in trusted server-side code or a secret manager; never embed it in a public browser bundle. HTTPS is required outside localhost.
