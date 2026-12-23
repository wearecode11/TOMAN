// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script} from "forge-std/Script.sol";
import {TomanToken} from "../src/TomanToken.sol";
import {ReserveRegistry} from "../src/ReserveRegistry.sol";
import {IssuanceController} from "../src/IssuanceController.sol";
import {RedemptionController} from "../src/RedemptionController.sol";

/// @notice Deployment bootstrap. The broadcaster is temporary admin and hands control to GOVERNANCE_ADMIN.
contract DeployToman is Script {
    event TomanSystemDeployed(
        address token,
        address reserveRegistry,
        address issuanceController,
        address redemptionController,
        address governanceAdmin
    );

    function run() external {
        uint256 privateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(privateKey);
        uint256 expectedChainId = vm.envUint("EXPECTED_CHAIN_ID");

        require(block.chainid == expectedChainId, "UNEXPECTED_CHAIN_ID");

        address pauser = vm.envAddress("PAUSER");
        address unpauser = vm.envAddress("UNPAUSER");
        address attestor = vm.envAddress("RESERVE_ATTESTOR");
        address issuer = vm.envAddress("ISSUER_OPERATOR");
        address redemptionOperator = vm.envAddress("REDEMPTION_OPERATOR");
        address governanceAdmin = vm.envAddress("GOVERNANCE_ADMIN");

        require(governanceAdmin != address(0) && governanceAdmin != deployer, "INVALID_GOVERNANCE_ADMIN");

        vm.startBroadcast(privateKey);

        TomanToken token = new TomanToken(deployer, pauser, unpauser);
        ReserveRegistry reserves = new ReserveRegistry(deployer, address(token), attestor);
        IssuanceController issuance =
            new IssuanceController(deployer, address(token), address(reserves), issuer);
        RedemptionController redemption =
            new RedemptionController(deployer, address(token), address(reserves), redemptionOperator);

        token.grantRole(token.MINTER_ROLE(), address(issuance));
        reserves.grantRole(reserves.REDEMPTION_CONTROLLER_ROLE(), address(redemption));

        bytes32 adminRole = token.DEFAULT_ADMIN_ROLE();
        token.grantRole(adminRole, governanceAdmin);
        token.renounceRole(adminRole, deployer);

        reserves.grantRole(reserves.DEFAULT_ADMIN_ROLE(), governanceAdmin);
        reserves.renounceRole(reserves.DEFAULT_ADMIN_ROLE(), deployer);

        issuance.grantRole(issuance.DEFAULT_ADMIN_ROLE(), governanceAdmin);
        issuance.renounceRole(issuance.DEFAULT_ADMIN_ROLE(), deployer);

        redemption.grantRole(redemption.DEFAULT_ADMIN_ROLE(), governanceAdmin);
        redemption.renounceRole(redemption.DEFAULT_ADMIN_ROLE(), deployer);

        vm.stopBroadcast();

        emit TomanSystemDeployed(
            address(token),
            address(reserves),
            address(issuance),
            address(redemption),
            governanceAdmin
        );
    }
}
