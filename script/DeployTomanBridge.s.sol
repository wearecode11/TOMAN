// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script} from "forge-std/Script.sol";
import {TomanBridge} from "../src/bridge/TomanBridge.sol";

/// @notice Deploy exactly one bridge endpoint on the currently selected EVM chain.
/// @dev Deploy the canonical endpoint with BRIDGE_CANONICAL_MODE=true on the origin chain.
///      Deploy a destination endpoint with BRIDGE_CANONICAL_MODE=false and its wrapped-token
///      address as BRIDGE_ASSET. Peer routes remain disabled until dual-chain verification.
contract DeployTomanBridge is Script {
    event TomanBridgeEndpointDeployed(
        address indexed bridge,
        address indexed asset,
        bool canonicalMode,
        uint256 indexed originChainId,
        address governance,
        address emergencyPauser,
        uint8 signatureThreshold
    );

    function run() external {
        uint256 privateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(privateKey);
        uint256 expectedChainId = vm.envUint("EXPECTED_CHAIN_ID");
        require(block.chainid == expectedChainId, "UNEXPECTED_CHAIN_ID");

        address governance = vm.envAddress("BRIDGE_GOVERNANCE");
        address emergencyPauser = vm.envAddress("BRIDGE_EMERGENCY_PAUSER");
        address asset = vm.envAddress("BRIDGE_ASSET");
        bool canonicalMode = vm.envBool("BRIDGE_CANONICAL_MODE");
        uint256 originChainId = vm.envUint("BRIDGE_ORIGIN_CHAIN_ID");
        uint8 threshold = uint8(vm.envUint("BRIDGE_SIGNATURE_THRESHOLD"));

        require(governance != address(0) && emergencyPauser != address(0), "BRIDGE_GOVERNANCE_ZERO");
        require(asset.code.length != 0, "BRIDGE_ASSET_HAS_NO_CODE");
        require(originChainId != 0, "BRIDGE_ORIGIN_CHAIN_ZERO");
        require(canonicalMode ? block.chainid == originChainId : block.chainid != originChainId, "BRIDGE_MODE_CHAIN_MISMATCH");

        address[] memory validators = new address[](5);
        for (uint256 i; i < 5; ++i) {
            validators[i] = vm.envAddress(string.concat("BRIDGE_VALIDATOR_", vm.toString(i + 1)));
            require(validators[i] != address(0), "BRIDGE_VALIDATOR_ZERO");
            require(validators[i] != deployer && validators[i] != governance, "BRIDGE_VALIDATOR_ROLE_COLLISION");
            require(validators[i].code.length == 0, "BRIDGE_VALIDATOR_MUST_BE_EOA");
            for (uint256 j; j < i; ++j) {
                require(validators[i] != validators[j], "BRIDGE_VALIDATORS_NOT_UNIQUE");
            }
        }
        require(threshold >= 3 && threshold <= 5, "BRIDGE_THRESHOLD_OUT_OF_RANGE");

        vm.startBroadcast(privateKey);
        TomanBridge bridge = new TomanBridge(
            governance,
            emergencyPauser,
            asset,
            canonicalMode,
            originChainId,
            validators,
            threshold
        );
        vm.stopBroadcast();

        emit TomanBridgeEndpointDeployed(
            address(bridge),
            asset,
            canonicalMode,
            originChainId,
            governance,
            emergencyPauser,
            threshold
        );
    }
}
