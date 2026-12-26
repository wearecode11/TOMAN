// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Minimal read-only interface to TOMAN's source-aware, freshness-enforcing price oracle.
interface ITomanMarketPriceOracle {
    function getPrice(bytes32 pairId) external view returns (uint256 priceWad, uint64 observedAt);
}
