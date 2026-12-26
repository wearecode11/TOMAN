# TOMAN Reserve SDK

TypeScript/viem helper for producing and submitting a full reserve-balance snapshot approved by the on-chain ReserveAttestationController.

## Implemented

- Reads the deployed controller's per-asset lastNonce, quorum and signer allowlist.
- Builds the exact EIP-712 message for the TOMAN Reserve Attestation version 1 domain.
- Compares the local digest with the deployed controller's digest(...) result.
- Requests signatures from injected signer adapters. An adapter may use an HSM/KMS, remote signing service or isolated EOA wallet; the SDK itself never holds private keys.
- Recovers every successful ECDSA signature, verifies the configured signer identity, sorts signers by numeric EVM address and returns only a valid threshold subset.
- Rechecks the live nonce, digest, signer membership and quorum before it returns an ABI-ready attestBalance write request.

The on-chain contract remains authoritative. It repeats signer membership, ordering, quorum, replay, expiry and nonce checks atomically.

## Example

    import { createPublicClient, http, type Address, type Hex } from "viem";
    import { ReserveAttestationClient } from "@toman/reserve-sdk";

    const chain = {
      id: 505,
      name: "DotOne Smart Chain",
      nativeCurrency: { name: "DOTO", symbol: "DOTO", decimals: 18 },
      rpcUrls: { default: { http: [process.env.DOTONE_RPC_URL!] } }
    };
    const publicClient = createPublicClient({ chain, transport: http(process.env.DOTONE_RPC_URL!) });
    const reserve = new ReserveAttestationClient({
      publicClient,
      chainId: 505,
      controllerAddress: process.env.RESERVE_ATTESTATION_CONTROLLER as Address
    });

    // Load five independent signer adapters from a secure KMS/HSM gateway.
    const signers = await loadReserveSignerAdapters();
    const assetId = process.env.RESERVE_ASSET_ID as Hex;
    const observedAt = BigInt(Math.floor(Date.now() / 1000));
    const payload = {
      reportId: reserve.createReportId(),
      assetId,
      verifiedQuantity: 250_000_000n,
      evidenceHash: reserve.hashEvidence(await readEncryptedCustodyEvidence()),
      observedAt,
      validUntil: observedAt + 15n * 60n,
      nonce: await reserve.nextNonce(assetId)
    };

    const prepared = await reserve.sign(payload, signers);
    const request = await reserve.buildWriteRequest(prepared);

    // Submit with an approved reserve-operations WalletClient after reviewing
    // the snapshot, evidence digest, quorum and gas/chain details.
    // const hash = await walletClient.writeContract(request);

## Timestamp and evidence policy

observedAt must be the actual time of the independently reconciled custody snapshot, not the transaction submission time. The contract stores this signed timestamp and the ReserveRegistry rejects a snapshot older than the asset's configured maxReportAgeSeconds. A signature is valid for at most one hour; production operations should normally use a much shorter validity window.

evidenceHash should be the Keccak-256 hash of encrypted evidence or a canonical digest of a private evidence bundle. Never put bank account numbers, names, personal identifiers, statements or raw custody documents in calldata/events. The hash is an audit commitment, not proof that the evidence is true or that the asset is held.

## Nonce concurrency and operational requirements

The controller enforces sequential per-asset nonces on-chain. nextNonce(assetId) reads the current chain value, but two independent signing workflows started simultaneously for the same asset can read the same next nonce. Serialize snapshot creation per asset in the reserve operations service, or use a durable distributed reservation/workflow lock with reconciliation and a defined retry policy. If the nonce is consumed before submission, this SDK refuses to build a write request; rebuild and re-sign the snapshot with the new nonce.

Production also requires independent custodian access, threshold signer key ceremony, KMS/HSM custody, signer rotation/revocation procedures, role monitoring, evidence retention/deletion controls, a secure approval UI, a reconciliation runbook, tests and independent audit. Five keys held by one operator or derived from one recovery phrase do not create an independent quorum.

## Commands

- npm install
- npm run typecheck

The test suite uses real ECDSA signatures from deterministic test-only private keys and checks quorum tolerance, signer identity, duplicate signers, nonce races, signer revocation, expiry and chain mismatch. These keys are test fixtures only.

The package is a signing/client library, not a custody provider, reconciliation service, signer gateway or payment/bank integration.
