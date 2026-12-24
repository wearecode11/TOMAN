// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title TomanPricing
/// @notice Fixed-point economic calculations used by TOMAN specifications and later oracle/reserve modules.
/// @dev All returned values are 18-decimal fixed-point. Prices are IRR (18 decimals) per one whole asset.
library TomanPricing {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant RIAL_PER_TOMAN = 1_000;
    uint256 internal constant BPS = 10_000;

    error ZeroPrice();
    error InvalidHaircut(uint256 haircutBps);
    error UnsupportedAssetDecimals(uint8 assetDecimals);

    /// @notice Indicative USDT value of one project TOMAN (1,000 IRR), given IRR per USDT in 18-decimal fixed-point.
    /// @param irrPerUsdtWad IRR per one whole USDT, scaled by 1e18.
    /// @return usdtPerTomanWad USDT per one TOMAN, scaled by 1e18.
    /// @dev This is a conversion calculation, not an oracle and not a guaranteed market quote.
    function usdtPerTomanWad(uint256 irrPerUsdtWad) internal pure returns (uint256) {
        if (irrPerUsdtWad == 0) revert ZeroPrice();
        return Math.mulDiv(RIAL_PER_TOMAN * WAD, WAD, irrPerUsdtWad);
    }

    /// @notice Conservative IRR value of an asset quantity after applying its reserve haircut.
    /// @param quantity Amount in the asset's native smallest units.
    /// @param assetDecimals ERC-20 decimals for that asset (0..36 supported).
    /// @param irrPerAssetWad IRR value of one whole asset, scaled by 1e18.
    /// @param haircutBps Reserve haircut in basis points (0..10,000).
    /// @return eligibleIrrWad Eligible reserve value in 18-decimal IRR units, rounded down.
    /// @dev Price freshness, asset eligibility, concentration caps, custody and attestation are
    ///      deliberately enforced by the reserve/oracle layers, not by this arithmetic library.
    function eligibleReserveValueIrrWad(
        uint256 quantity,
        uint8 assetDecimals,
        uint256 irrPerAssetWad,
        uint16 haircutBps
    ) internal pure returns (uint256 eligibleIrrWad) {
        if (irrPerAssetWad == 0) revert ZeroPrice();
        if (haircutBps > BPS) revert InvalidHaircut(haircutBps);
        if (assetDecimals > 36) revert UnsupportedAssetDecimals(assetDecimals);

        // Full-precision conversion directly from native base units to 18-decimal IRR.
        // This avoids overflowing an intermediate quantityWad for low-decimal assets.
        uint256 grossValueWad = Math.mulDiv(quantity, irrPerAssetWad, 10 ** assetDecimals);
        eligibleIrrWad = Math.mulDiv(grossValueWad, BPS - haircutBps, BPS);
    }
}
