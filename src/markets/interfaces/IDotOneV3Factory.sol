// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Minimal read/write surface used from DotOneSwap V3 core.
interface IDotOneV3Factory {
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
}
