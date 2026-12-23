// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script} from "forge-std/Script.sol";
import {TomanToken} from "../src/TomanToken.sol";
import {ReserveRegistry} from "../src/ReserveRegistry.sol";
import {IssuanceController} from "../src/IssuanceController.sol";
import {RedemptionController} from "../src/RedemptionController.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {HolderAssembly} from "../src/HolderAssembly.sol";
import {CoalitionManager} from "../src/CoalitionManager.sol";
import {TomanTimelock} from "../src/TomanTimelock.sol";
import {DualChamberGovernor} from "../src/DualChamberGovernor.sol";

/// @notice Full-system deployment bootstrap. Admin control ends at the governance timelock.
contract DeployToman is Script {
    event TomanSystemDeployed(
        address token,
        address reserveRegistry,
        address issuanceController,
        address redemptionController,
        address identityRegistry,
        address holderAssembly,
        address coalitionManager,
        address governor,
        address timelock
    );

    function run() external {
        uint256 privateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(privateKey);
        uint256 expectedChainId = vm.envUint("EXPECTED_CHAIN_ID");
        require(block.chainid == expectedChainId, "UNEXPECTED_CHAIN_ID");

        address pauser = vm.envAddress("PAUSER");
        address unpauser = vm.envAddress("UNPAUSER");
        address reserveAttestor = vm.envAddress("RESERVE_ATTESTOR");
        address issuer = vm.envAddress("ISSUER_OPERATOR");
        address redemptionOperator = vm.envAddress("REDEMPTION_OPERATOR");
        address identityAttestor = vm.envAddress("IDENTITY_ATTESTOR");

        // Separate critical roles so one compromised operator cannot attest and issue against its own report.
        require(pauser != unpauser, "PAUSE_ROLES_MUST_BE_SEPARATE");
        require(pauser != deployer && unpauser != deployer, "PAUSE_KEYS_MUST_BE_SEPARATE");
        require(reserveAttestor != issuer, "RESERVE_ATTESTOR_MUST_BE_INDEPENDENT");
        require(reserveAttestor != redemptionOperator, "RESERVE_AND_REDEMPTION_MUST_BE_SEPARATE");
        require(identityAttestor != deployer, "IDENTITY_ATTESTOR_MUST_BE_SEPARATE");
        require(identityAttestor != reserveAttestor, "IDENTITY_AND_RESERVE_ATTESTORS_MUST_BE_SEPARATE");
        require(identityAttestor != issuer, "IDENTITY_ATTESTOR_MUST_BE_SEPARATE_FROM_ISSUER");
        require(identityAttestor != redemptionOperator, "IDENTITY_ATTESTOR_MUST_BE_SEPARATE_FROM_REDEMPTION");

        vm.startBroadcast(privateKey);

        TomanToken token = new TomanToken(deployer, pauser, unpauser);
        ReserveRegistry reserves = new ReserveRegistry(deployer, address(token), reserveAttestor);
        IssuanceController issuance =
            new IssuanceController(deployer, address(token), address(reserves), issuer);
        RedemptionController redemption =
            new RedemptionController(deployer, address(token), address(reserves), redemptionOperator);

        token.setIssuanceController(address(issuance));
        reserves.grantRole(reserves.REDEMPTION_CONTROLLER_ROLE(), address(redemption));

        TomanTimelock timelock = new TomanTimelock(deployer);
        IdentityRegistry identities = new IdentityRegistry(deployer, identityAttestor);
        HolderAssembly holderAssembly = new HolderAssembly(address(identities));
        identities.setHolderAssembly(address(holderAssembly));
        identities.grantRole(identities.DEFAULT_ADMIN_ROLE(), address(timelock));
        identities.renounceRole(identities.DEFAULT_ADMIN_ROLE(), deployer);
        CoalitionManager coalitions = new CoalitionManager(address(identities));
        DualChamberGovernor governor = new DualChamberGovernor(
            address(token),
            address(identities),
            address(holderAssembly),
            address(timelock)
        );

        timelock.grantRole(timelock.PROPOSER_ROLE(), address(governor));
        timelock.grantRole(timelock.CANCELLER_ROLE(), address(governor));

        // Transfer contract administration to the timelock, then remove the deployer.
        token.grantRole(token.DEFAULT_ADMIN_ROLE(), address(timelock));
        token.renounceRole(token.DEFAULT_ADMIN_ROLE(), deployer);

        reserves.grantRole(reserves.DEFAULT_ADMIN_ROLE(), address(timelock));
        reserves.renounceRole(reserves.DEFAULT_ADMIN_ROLE(), deployer);

        issuance.grantRole(issuance.DEFAULT_ADMIN_ROLE(), address(timelock));
        issuance.renounceRole(issuance.DEFAULT_ADMIN_ROLE(), deployer);

        redemption.grantRole(redemption.DEFAULT_ADMIN_ROLE(), address(timelock));
        redemption.renounceRole(redemption.DEFAULT_ADMIN_ROLE(), deployer);

        timelock.renounceRole(timelock.DEFAULT_ADMIN_ROLE(), deployer);

        vm.stopBroadcast();

        emit TomanSystemDeployed(
            address(token),
            address(reserves),
            address(issuance),
            address(redemption),
            address(identities),
            address(holderAssembly),
            address(coalitions),
            address(governor),
            address(timelock)
        );
    }
}
