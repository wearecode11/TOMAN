// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title TomanWrappedToken
/// @notice Non-governance wrapped TOMAN representation for one explicitly configured destination bridge.
/// @dev The bridge can be configured exactly once. No admin mint, arbitrary transfer, or supply-reset path exists.
contract TomanWrappedToken is ERC20 {
    address public immutable admin;
    address public bridge;

    error ZeroAddress();
    error Unauthorized();
    error BridgeAlreadyConfigured();
    error BridgeMustBeContract();
    error InvalidMint();
    error OnlyBridgeCanBurn();

    event BridgeConfigured(address indexed bridge);

    constructor(address governance, string memory tokenName, string memory tokenSymbol)
        ERC20(tokenName, tokenSymbol)
    {
        if (governance == address(0)) revert ZeroAddress();
        admin = governance;
    }

    /// @notice Permanently bind mint authority to the destination TomanBridge endpoint.
    function configureBridge(address bridgeAddress) external {
        if (msg.sender != admin) revert Unauthorized();
        if (bridge != address(0)) revert BridgeAlreadyConfigured();
        if (bridgeAddress == address(0)) revert ZeroAddress();
        if (bridgeAddress.code.length == 0) revert BridgeMustBeContract();

        bridge = bridgeAddress;
        emit BridgeConfigured(bridgeAddress);
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != bridge || bridge == address(0)) revert Unauthorized();
        if (to == address(0) || amount == 0) revert InvalidMint();
        _mint(to, amount);
    }

    /// @notice Burn tokens escrowed by TomanBridge during an explicit burn-to-origin request.
    /// @dev No public burn/burnFrom exists: holders must use the bridge's message-emitting exit path.
    function burnBridgeEscrow(uint256 amount) external {
        if (msg.sender != bridge || bridge == address(0)) revert OnlyBridgeCanBurn();
        if (amount == 0) revert InvalidMint();
        _burn(msg.sender, amount);
    }
}
