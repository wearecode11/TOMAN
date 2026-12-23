// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {TomanPricing} from "../src/libraries/TomanPricing.sol";

contract TomanPricingTest is Test {
    function callUsdtPerTomanWad(uint256 price) external pure returns (uint256) {
        return TomanPricing.usdtPerTomanWad(price);
    }

    function callEligibleReserveValue(uint256 quantity, uint8 decimals_, uint256 price, uint16 haircut)
        external
        pure
        returns (uint256)
    {
        return TomanPricing.eligibleReserveValueIrrWad(quantity, decimals_, price, haircut);
    }

    function testOneMillionRialPerUsdtQuotesOneTomanAt000001Usdt() external pure {
        uint256 irrPerUsdtWad = 1_000_000e18;
        assert(TomanPricing.usdtPerTomanWad(irrPerUsdtWad) == 1e13);
    }

    function testOneUsdtReserveValueAfterOnePercentHaircut() external pure {
        uint256 oneUsdt = 1e6; // USDT commonly uses 6 decimals.
        uint256 irrPerUsdtWad = 1_000_000e18;
        uint256 eligible = TomanPricing.eligibleReserveValueIrrWad(
            oneUsdt, 6, irrPerUsdtWad, 100
        );
        assert(eligible == 990_000e18);
    }

    function testNoHaircutPreservesValue() external pure {
        uint256 eligible = TomanPricing.eligibleReserveValueIrrWad(
            2e18, 18, 5e18, 0
        );
        assert(eligible == 10e18);
    }

    function testFullHaircutProducesZeroEligibleValue() external pure {
        uint256 eligible = TomanPricing.eligibleReserveValueIrrWad(
            1e18, 18, 100e18, 10_000
        );
        assert(eligible == 0);
    }

    function testFuzzHaircutNeverExceedsGrossValue(uint128 quantity, uint16 haircutBps) external pure {
        haircutBps = uint16(uint256(haircutBps) % 10_001);
        uint256 gross = TomanPricing.eligibleReserveValueIrrWad(
            uint256(quantity), 18, 1e18, 0
        );
        uint256 eligible = TomanPricing.eligibleReserveValueIrrWad(
            uint256(quantity), 18, 1e18, haircutBps
        );
        assert(eligible <= gross);
    }

    function testRejectsZeroPrice() external {
        vm.expectRevert(TomanPricing.ZeroPrice.selector);
        this.callUsdtPerTomanWad(0);
    }

    function testRejectsHaircutAbove100Percent() external {
        vm.expectRevert(
            abi.encodeWithSelector(TomanPricing.InvalidHaircut.selector, uint256(10_001))
        );
        this.callEligibleReserveValue(1e18, 18, 1e18, 10_001);
    }
}
