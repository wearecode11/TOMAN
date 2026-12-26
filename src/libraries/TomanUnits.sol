// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title TomanUnits
/// @notice Canonical denomination helpers. Both arguments use 18-decimal fixed-point units.
/// @dev The TOMAN token unit is defined as exactly 1,000 IRR. This is a denomination, not a live FX quote.
library TomanUnits {
    uint256 internal constant TOKEN_DECIMALS = 18;
    uint256 internal constant RIAL_PER_TOMAN = 1_000;
    uint256 internal constant ONE_TOMAN = 10 ** TOKEN_DECIMALS;

    error RialAmountNotExactlyConvertible(uint256 rialAmount);

    /// @notice Converts a TOMAN amount (18 decimals) to its IRR-denominated amount (18 decimals).
    function tomanToRial(uint256 tomanAmount) internal pure returns (uint256) {
        return tomanAmount * RIAL_PER_TOMAN;
    }

    /// @notice Converts an IRR amount (18 decimals) to TOMAN (18 decimals).
    /// @dev Reverts instead of silently rounding away a remainder.
    function rialToToman(uint256 rialAmount) internal pure returns (uint256) {
        if (rialAmount % RIAL_PER_TOMAN != 0) {
            revert RialAmountNotExactlyConvertible(rialAmount);
        }
        return rialAmount / RIAL_PER_TOMAN;
    }
}
