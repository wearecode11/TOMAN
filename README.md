# TOMAN — Iranian Toman Token System

A Foundry/Solidity codebase for a reserve-backed TOMAN token on an EVM-compatible network. DotOne is the intended canonical network; deployment is deliberately not configured with an assumed RPC URL or chain ID.

> **Not audited. Not deployed. Not a legal or banking approval.** Do not use real funds or represent TOMAN as redeemable until reserve custody, redemption operations, legal permissions, security review, and independent audits are in place.

## Current implementation

- **TomanToken** — ERC-20 named `Iranian Toman`, symbol `TOMAN`, 18 decimals, Permit, Votes checkpoints, holder burn, and emergency pause. Pausing and unpausing are separate roles. The mint controller is configured exactly once.
- **ReserveRegistry** — records unique, off-chain reserve report references and the attested backing amount in TOMAN base units. A reserve reduction is rejected if it would put reported backing below total token supply.
- **IssuanceController** — only authorized issuers can mint, and each issuance is capped by `verifiedBacking - totalSupply`. Each issuance ID is single-use.
- **RedemptionController** — escrows holder tokens; the requester may cancel, an operator may reject and return them, or an operator may complete after the fiat payout. Completion atomically burns escrowed TOMAN and reduces recorded backing by the same amount.

## Important trust boundaries

1. The contracts cannot inspect a bank account or independently prove that fiat reserves exist. An `ATTESTOR_ROLE` holder records an off-chain verification reference. The quality, independence, frequency, and legal accountability of that verification are operational requirements.
2. `completeRedemption` records an operator's assertion that an off-chain fiat payout has already occurred. The contract cannot verify a bank transfer. The payout reference is stored as a hash; do not put personal or banking data on-chain.
3. `REDEMPTION_CONTROLLER_ROLE` is granted to the redemption contract so a successful redemption burns TOMAN and consumes the matching reserve amount atomically. A failed operation reverts both.
4. The admin role can change role holders. During deployment it must be handed to a properly governed multisig/timelock. The temporary deployer must lose admin access.
5. The emergency pause stops token transfers, minting, and burns. It is not a selective account freeze and does not provide a complete fraud-investigation or dispute-resolution process.

## Build and test

Requires [Foundry](https://getfoundry.sh/).

```bash
forge install OpenZeppelin/openzeppelin-contracts@v5.6.0 --no-commit
forge install foundry-rs/forge-std@v1.9.7 --no-commit
forge test -vvv
```

## Deployment preparation

1. Complete independent code review and audit; resolve all findings.
2. Establish documented reserve custody and independent attestation procedures.
3. Establish an operational redemption process and legal eligibility/AML controls.
4. Create a multisig or timelock and dedicate separate addresses for reserve attestation, issuance, redemption, pause, and unpause.
5. Confirm DotOne's live chain ID, RPC, explorer, and compiler/network support from authoritative network documentation.
6. Copy `.env.example` to an untracked `.env` and fill in the required values. Never commit private keys. Foundry loads the local `.env` file automatically.

Run the deployment script only after the above checks, against a testnet first:

```bash
forge script script/DeployToman.s.sol:DeployToman --rpc-url dotone --broadcast
```

The deployment script checks the expected chain ID, deploys the four contracts, permanently binds mint authority to `IssuanceController`, grants reserve-consumption authority only to `RedemptionController`, transfers admin roles to `GOVERNANCE_ADMIN`, and renounces the temporary deployer's admin roles.

## Not implemented yet

- Dual-chamber governance (TOMAN-weighted Token Chamber plus one-verified-person/one-vote Holder Assembly), delegation, coalitions, and timelock execution.
- Cross-chain burn/mint bridge and replay-protected messaging. No bridge role or destination-chain minting is enabled in this phase.
- Identity uniqueness/privacy registry, formal account-freezing process, and dispute/appeal workflow.
- Fiat custody integrations, bank APIs, reserve attestations with external cryptographic proof, or redemption settlement integrations.

These are separate security-critical workstreams, not implied by the token contract. Cross-chain support must not be enabled until the canonical supply model and bridge provider are independently reviewed and tested.

## Unit conventions

All reserve and issuance amounts use the token's 18-decimal base units. For example, `1 TOMAN = 1e18` units. The legal definition of the fiat peg, denomination, conversion, fees, and redemption terms must be published separately and must not be inferred from the token symbol.
