# TOMAN Smart Commerce SDK

A TypeScript/viem client for the Stage 7 TOMAN TradeFactory, isolated TradeEscrow instances, evidence gateway and arbitration docket. This package is currently repository-local; it is not published to a public package registry.

## Requirements

- Node.js 22.6+
- viem v2
- A viem PublicClient and a WalletClient connected to the same EVM chain as the deployed TradeFactory
- A private Commerce API URL available to the calling application

Install and type-check:

\`\`\`sh
npm install
npm run typecheck
\`\`\`

## Initialization

\`\`\`ts
import { createPublicClient, createWalletClient, http } from "viem";
import { TomanCommerceSdk } from "./src/index.ts";

const chain = {
  id: 505,
  name: "DotOne Smart Chain",
  nativeCurrency: { name: "DOTO", symbol: "DOTO", decimals: 18 },
  rpcUrls: { default: { http: [process.env.DOTONE_RPC_URL!] } }
};

// In a browser, provide the wallet client from the user's injected wallet connector.
const publicClient = createPublicClient({ chain, transport: http(process.env.DOTONE_RPC_URL!) });
const walletClient = createWalletClient({ chain, transport: http(process.env.WALLET_RPC_URL!) });

const sdk = new TomanCommerceSdk({
  publicClient,
  walletClient,
  chainId: 505,
  factory: process.env.COMMERCE_FACTORY_ADDRESS as \`0x${string}\`,
  apiUrl: process.env.COMMERCE_API_URL!
});
\`\`\`

The example shows the client boundary only. For a real user wallet, use the application's wallet connector and never put user private keys into a backend process.

## Main workflow

1. Seller constructs immutable terms and calls signTradeAgreement({ buyer, terms }). The SDK reproduces the EIP-712 digest and compares it with the deployed Factory's tradeAgreementDigest before signing. It refuses to sign when the local and contract digests differ.
2. Buyer calls createTrade({ terms, sellerSignature, buyer }).
3. Read on-chain state using readTrade(tradeId).
4. Buyer approves exact TOMAN and funds using fundTrade(escrow).
5. Delivery attestor signs signDeliveryAttestation(...). The configured reviewer quorum independently signs the same evidence/milestone; seller submits all signatures with requestMilestoneRelease(...).
6. A participant can upload evidence with uploadEvidence(...); the API only receives the signature and bytes, never wallet keys.
7. For disputes, buyer/seller opens the on-chain dispute, then signs an evidence docket registration with raiseDispute(...).
8. Buyer, seller, arbitrator or delivery attestor can retrieve the docket/decision with readArbitrationCase(...) after signing an access request.
9. The named arbitrator signs and submits a decision with submitArbitrationDecision(...); the SDK records it with the API and submits resolveDispute from the arbitrator's wallet. If wallet submission fails after the decision is saved, executeRecordedDecision(...) retrieves the signed docket with a fresh access signature and resubmits that same split from the arbitrator wallet.

Every write requires the connected wallet to have the matching on-chain role. SDK functions never hold keys or silently substitute another account. The application should wait for transaction receipts and refresh state after finality.

## Current limitations

- Chain-specific contract and API addresses must be configured by the integrator.
- API evidence storage currently uses a single-host encrypted filesystem adapter. See commerce-api/README.md.
- The SDK does not provide a carrier integration or independent arbitrator credential verification.
- No custody, payment, fiat redemption, public API key-management, global webhook delivery, multi-chain transport, or public npm distribution is included.
- The SDK is CI type-checked but still requires independent code review and end-to-end testing against a deployed test system before production use.

## Independent delivery reviewer workflow (updated)

- `TradeTerms` includes `deliveryReviewers` and `deliveryReviewQuorum`. Both values are bound into the seller's Factory-domain EIP-712 signature. Reviewer addresses are unique and must differ from buyer, seller, arbitrator and delivery attestor. The current contract cap is five reviewers.
- After evidence upload and attestor signing, each configured reviewer connects their own wallet, downloads the encrypted evidence, independently inspects it and signs the escrow-domain `DeliveryReview` EIP-712 message. The digest includes the exact trade, milestone, evidence hash, delivery-attestation digest, reviewer wallet and delivery timestamps.
- The seller's `requestMilestoneRelease` call now includes the reviewer addresses and matching signatures. The SDK calls the API to verify that the encrypted evidence metadata, attestor and reviewer quorum match before preparing the transaction; the contract repeats the quorum and signature checks on-chain.
- The SDK never collects or stores private keys. It accepts wallet signatures through the supplied WalletClient. A configured reviewer must independently operate their own wallet.
- Current API reviewer signature verification supports 65-byte EOA signatures. Although the contract's OpenZeppelin `SignatureChecker` also supports ERC-1271, API-side ERC-1271 support is not implemented in this revision.
