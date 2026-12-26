# TOMAN Margin UI

A local MetaMask frontend for the Stage 10 `TomanMarginEngine`. It reads market and insurance state, approves exact TOMAN collateral, opens isolated positions, checks position health, closes owned positions, invokes permissionless liquidation and contributes to the insurance pool.

## Run locally

```sh
cd margin-ui
npm install
cp .env.example .env
# Set the verified TomanMarginEngine and canonical TomanToken addresses in .env.
npm run dev
```

Open the local Vite URL with MetaMask connected to DotOne Smart Chain (chain ID 505). The UI checks that the token address equals the immutable `toman()` address returned by the engine before enabling interactions.

## Before opening any position

- Governance must configure the market and its approved `TomanPriceOracle` pair.
- The oracle must be fresh and a reference price must be initialized.
- The market must be enabled and not circuit-broken.
- The insurance pool must have unreserved liquidity for the position's maximum-profit cap.
- The user must have enough TOMAN for the complete gross isolated collateral plus transaction fees.
- The trader must understand that a long's price limit is a maximum and a short's price limit is a minimum.

The interface does not configure governance, oracle sources, market risk parameters, bridge routes, a keeper or an external data provider. Market refresh is permissionless and can trip the configured breaker after a large deviation; it is exposed as an operational control, not a routine trading action.

## Security scope

The wallet signs locally; this app never requests a private key or seed phrase. Contract amounts are parsed as 18-decimal bigint values. The user interface is not an audit, a market-making service, price oracle, liquidation keeper, or a guarantee of transaction execution. It is not production-ready until the contracts and full lifecycle have passed independent review and final integration tests.


## Emergency Council settlement workflow

The interface includes a 3-of-5 Emergency Council flow for a market that has already tripped its circuit breaker:

1. Connect the selected Emergency Council signer and enter the deployed Council address, market ID, emergency price, validity duration and incident reason.
2. Select **Prepare signed action**. The app checks that the market is breaker-paused, the Council is bound to the engine, and the local EIP-712 digest exactly matches `marginSettlementPriceDigest` on-chain.
3. Each of three distinct configured Council signers connects their own wallet and chooses **Sign with connected Council wallet**. The app verifies signer membership and stores signatures in session storage, never private keys.
4. Any connected account can submit the three or more verified signatures. The contract rechecks the Council nonce, signature threshold, signature deadline and engine's 24-hour settlement-price bound.

Do not collect signatures for a price that has not been independently reviewed by each signer. The emergency price does not enable new positions and does not reset the circuit breaker. Timelock governance must still review the oracle incident and reset/reseed the market before trading resumes.

The position panel displays the on-chain funding preview separately from equity: gross accrued financing charge, the charge payable after the isolated-collateral cap, and collateral remaining after that charge. These values are read-only and do not settle funding.
