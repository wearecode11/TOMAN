// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Minimal read-only pool surface used to verify an initialized market price.
interface IDotOneV3Pool {
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );
}
