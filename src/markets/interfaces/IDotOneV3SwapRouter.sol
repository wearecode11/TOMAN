// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Minimal official DotOneSwap V3 SwapRouter interface.
interface IDotOneV3SwapRouter {
    function factory() external view returns (address);
    function WETH9() external view returns (address);
}
