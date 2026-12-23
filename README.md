# TOMAN — Iranian Toman Token System

A Foundry/Solidity codebase for a proposed reserve-backed TOMAN token on an EVM-compatible network. DotOne is the intended canonical network; deployment is deliberately not configured with an assumed RPC URL or chain ID.

> **Not audited. Not deployed. Not a legal or banking approval.** Do not use real funds or represent TOMAN as redeemable until reserve custody, redemption operations, legal permissions, security review, and independent audits are in place.

## Implemented contracts

### Reserve-backed token core

- **TomanToken** — ERC-20 named `Iranian Toman`, symbol `TOMAN`, 18 decimals, Permit, Votes checkpoints, holder burn, and emergency pause. Pausing and unpausing are separate roles. The mint controller is configured exactly once.
- **ReserveRegistry** — records unique, off-chain reserve report references and the attested backing amount in TOMAN base units. A reserve reduction is rejected if it would put reported backing below total token supply.
- **IssuanceController** — only authorized issuers can mint, and each issuance is capped by `verifiedBacking - totalSupply`. Each issuance ID is single-use.
- **RedemptionController** — escrows holder tokens; the requester may cancel, an operator may reject and return them, or an operator may complete after the fiat payout. Completion atomically burns escrowed TOMAN and reduces recorded backing by the same amount.

### Dual-chamber governance

- **IdentityRegistry** — binds one active identity commitment to one wallet. Attestors must perform off-chain uniqueness checks; raw personal data must never be published on-chain.
- **HolderAssembly** — gives each verified identity one checkpointed human vote. Members can delegate only to another currently verified member, directly or by EIP-712 signature. Direct delegation, revocation, and wallet recovery invalidate stale signed delegations. Delegation changes are checkpointed, so a proposal uses the delegation state at its snapshot.
- **CoalitionManager** — lets verified members create and join coalitions and select a representative. Coalition membership itself does not create votes or move votes; every member must separately delegate their HolderAssembly vote to the representative.
- **DualChamberGovernor** — uses historical TOMAN voting power and historical verified-human voting power. Both chambers must independently reach quorum and a two-thirds supermajority. Token quorum is 10% of historical supply; Holder Assembly quorum is 20% of historical verified members. Abstentions count toward quorum but not the decisive-vote denominator. Voting lasts seven days.
- **TomanTimelock** — enforces at least 72 hours between scheduling and execution. Every governance proposal is subject to the delay.

## Governance rules in this release

1. **Token Chamber:** voting weight is TOMAN voting power from the token's ERC20Votes checkpoint. A holder must delegate their token votes before the proposal snapshot to activate voting power.
2. **Holder Assembly:** each active identity commitment contributes one vote. One address can represent multiple people only where those people separately delegate to it.
3. **Snapshot:** both chambers use the block immediately before proposal creation. Membership, token voting power, and human delegations changed after that block do not affect that proposal.
4. **Dual approval:** failure to reach quorum or the two-thirds approval threshold in either chamber defeats the proposal.
5. **Coalitions:** a coalition is an organizing tool, not a voting entity. It cannot manufacture or multiply voting units.
6. **Execution:** a successful proposal must be queued and executed through the timelock. Execution is permissionless after the minimum delay.
7. **Administration:** the deployment script transfers token, reserve, issuance, redemption, and identity-registry administration to the timelock. The temporary deployer renounces admin roles.

## Identity and privacy limitations

The on-chain registry prevents the same active commitment from being registered to multiple wallets. It does **not** independently prove that two different commitments belong to different real-world people. That uniqueness guarantee depends on the off-chain identity-verification provider and attestors. Commitments should be generated using a keyed, deterministic provider process—not a plain hash of a national ID, passport, phone number, or other guessable identifier. A future ZK or multi-provider credential system is still required for stronger privacy and trust minimization.

Wallet recovery is handled by the identity attestor calling `replaceWallet` after an off-chain recovery check. This preserves the identity's one-vote unit and the historical checkpoint before the wallet change.

## Build and test

Requires [Foundry](https://getfoundry.sh/).

```bash
forge install OpenZeppelin/openzeppelin-contracts@v5.6.0 --no-commit
forge install foundry-rs/forge-std@v1.9.7 --no-commit
forge build --sizes
forge test -vvv
```

## Deployment preparation

1. Complete independent code review and audit; resolve all findings.
2. Establish documented reserve custody and independent attestation procedures.
3. Establish an operational redemption process and legal eligibility/AML controls.
4. Prepare separate operational addresses for pausing, unpausing, reserve attestation, issuance, redemption, and identity attestation.
5. Confirm DotOne's live chain ID, RPC, explorer, and compiler/network support from authoritative network documentation.
6. Copy `.env.example` to an untracked `.env` and fill in the required values. Never commit private keys. Foundry loads the local `.env` file automatically.

Run the full deployment script only after the above checks, against a testnet first:

```bash
forge script script/DeployToman.s.sol:DeployToman --rpc-url dotone --broadcast
```

The script deploys the complete token, reserve, issuance, redemption, identity, assembly, coalition, governor, and timelock system. It grants the governor proposer/canceller rights, opens execution after the timelock, transfers contract admin roles to the timelock, and removes the temporary deployer's admin privileges. It also rejects reused deployer keys for pause/identity roles and requires the identity, reserve, issuance, and redemption operators to be separated. **Review all role addresses and the chain ID before broadcast.**

## Still not implemented

- A multi-provider or zero-knowledge identity credential system. Current uniqueness depends on trusted attestors.
- A formal emergency council, selective freezing, appeals/dispute handling, and narrowly scoped emergency powers.
- Cross-chain burn/mint bridge and replay-protected messaging. No bridge or destination-chain minting is enabled.
- Fiat custody integrations, bank APIs, reserve attestations with independent external cryptographic proof, and automated redemption settlement.
- Management dashboard and public holder/governance UI.
- Legal assessment, independent audits, and testnet/mainnet launch procedures.

Cross-chain support must not be enabled until the canonical supply model and bridge provider are independently reviewed and tested.

## Unit conventions

All reserve and issuance amounts use the token's 18-decimal base units. For example, `1 TOMAN = 1e18` units. The legal definition of the fiat peg, denomination, conversion, fees, and redemption terms must be published separately and must not be inferred from the token symbol.
