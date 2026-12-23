// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {TomanUnits} from "../src/libraries/TomanUnits.sol";

contract TomanUnitsTest is Test {
    function callRialToToman(uint256 amount) external pure returns (uint256) {
        return TomanUnits.rialToToman(amount);
    }

    function testOneTomanEqualsTenRial() external pure {
        uint256 oneToman = 1e18;
        assert(TomanUnits.tomanToRial(oneToman) == 10e18);
    }

    function testOneThousandTomanEqualsTenThousandRial() external pure {
        uint256 oneThousandToman = 1_000e18;
        assert(TomanUnits.tomanToRial(oneThousandToman) == 10_000e18);
    }

    function testRialToTomanRoundTrip() external pure {
        uint256 rialAmount = 123_450e18;
        uint256 tomanAmount = TomanUnits.rialToToman(rialAmount);
        assert(TomanUnits.tomanToRial(tomanAmount) == rialAmount);
    }

    function testFuzzConversionRoundTrip(uint128 tomanWholeUnits) external pure {
        uint256 tomanAmount = uint256(tomanWholeUnits) * 1e18;
        uint256 rialAmount = TomanUnits.tomanToRial(tomanAmount);
        assert(TomanUnits.rialToToman(rialAmount) == tomanAmount);
    }

    function testRialToTomanRejectsNonDivisibleAmount() external {
        vm.expectRevert(
            abi.encodeWithSelector(TomanUnits.RialAmountNotExactlyConvertible.selector, uint256(11))
        );
        this.callRialToToman(11);
    }
}
