// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script} from "forge-std/Script.sol";
import {TomanWrappedToken} from "../src/bridge/TomanWrappedToken.sol";

/// @notice Deploy the destination-chain wrapped TOMAN asset.
/// @dev Set BRIDGE_WRAPPED_GOVERNANCE to the destination governance Timelock. That Timelock
///      performs the one-time configureBridge call after the destination TomanBridge is deployed.
contract DeployTomanWrappedToken is Script {
    event TomanWrappedTokenDeployed(
        address indexed token,
        address indexed governance,
        string tokenName,
        string tokenSymbol
    );

    function run() external {
        uint256 privateKey = vm.envUint("PRIVATE_KEY");
        uint256 expectedChainId = vm.envUint("EXPECTED_CHAIN_ID");
        require(block.chainid == expectedChainId, "UNEXPECTED_CHAIN_ID");

        address governance = vm.envAddress("BRIDGE_WRAPPED_GOVERNANCE");
        string memory tokenName = vm.envString("BRIDGE_WRAPPED_NAME");
        string memory tokenSymbol = vm.envString("BRIDGE_WRAPPED_SYMBOL");
        require(governance != address(0), "BRIDGE_WRAPPED_GOVERNANCE_ZERO");
        require(bytes(tokenName).length != 0 && bytes(tokenSymbol).length != 0, "BRIDGE_WRAPPED_METADATA_EMPTY");

        vm.startBroadcast(privateKey);
        TomanWrappedToken token = new TomanWrappedToken(governance, tokenName, tokenSymbol);
        vm.stopBroadcast();

        emit TomanWrappedTokenDeployed(address(token), governance, tokenName, tokenSymbol);
    }
}
