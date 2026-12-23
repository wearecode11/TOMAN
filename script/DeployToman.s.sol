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
        // REDEMPTION_OPERATOR is retained as the first settlement signer for compatibility.
        address redemptionSigner1 = vm.envAddress("REDEMPTION_OPERATOR");
        address redemptionSigner2 = vm.envAddress("REDEMPTION_SIGNER_2");
        address redemptionSigner3 = vm.envAddress("REDEMPTION_SIGNER_3");
        address redemptionSigner4 = vm.envAddress("REDEMPTION_SIGNER_4");
        address redemptionSigner5 = vm.envAddress("REDEMPTION_SIGNER_5");
        address identityAttestor = vm.envAddress("IDENTITY_ATTESTOR");

        address[] memory controlledAddresses = new address[](10);
        controlledAddresses[0] = pauser;
        controlledAddresses[1] = unpauser;
        controlledAddresses[2] = reserveAttestor;
        controlledAddresses[3] = issuer;
        controlledAddresses[4] = redemptionSigner1;
        controlledAddresses[5] = identityAttestor;
        controlledAddresses[6] = redemptionSigner2;
        controlledAddresses[7] = redemptionSigner3;
        controlledAddresses[8] = redemptionSigner4;
        controlledAddresses[9] = redemptionSigner5;

        for (uint256 i; i < controlledAddresses.length; ++i) {
            require(controlledAddresses[i] != address(0), "ROLE_ADDRESS_ZERO");
            require(controlledAddresses[i] != deployer, "ROLE_MUST_DIFFER_FROM_DEPLOYER");
            for (uint256 j = i + 1; j < controlledAddresses.length; ++j) {
                require(controlledAddresses[i] != controlledAddresses[j], "ROLE_ADDRESSES_MUST_BE_UNIQUE");
            }
        }
        address[] memory settlementSigners = new address[](5);
        settlementSigners[0] = redemptionSigner1;
        settlementSigners[1] = redemptionSigner2;
        settlementSigners[2] = redemptionSigner3;
        settlementSigners[3] = redemptionSigner4;
        settlementSigners[4] = redemptionSigner5;

        vm.startBroadcast(privateKey);

        TomanToken token = new TomanToken(deployer, pauser, unpauser);
        ReserveRegistry reserves = new ReserveRegistry(deployer, address(token), reserveAttestor);
        IssuanceController issuance =
            new IssuanceController(deployer, address(token), address(reserves), issuer);
        RedemptionController redemption =
            new RedemptionController(deployer, address(token), address(reserves), settlementSigners, 3);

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
