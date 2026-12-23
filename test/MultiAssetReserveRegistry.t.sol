// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {ReserveRegistry} from "../src/ReserveRegistry.sol";

contract MockTomanSupply {
    uint256 public totalSupply;
    function setSupply(uint256 value) external { totalSupply = value; }
}

contract MockReservePriceOracle {
    struct Price { uint256 value; uint64 observedAt; bool exists; }
    mapping(bytes32 => Price) private _prices;

    error MissingPrice(bytes32 pairId);

    function setPrice(bytes32 pairId, uint256 value, uint64 observedAt) external {
        _prices[pairId] = Price(value, observedAt, true);
    }

    function getPrice(bytes32 pairId) external view returns (uint256 priceWad, uint64 observedAt) {
        Price memory price = _prices[pairId];
        if (!price.exists) revert MissingPrice(pairId);
        return (price.value, price.observedAt);
    }
}

contract MultiAssetReserveRegistryTest is Test {
    bytes32 internal constant IRR_ID = keccak256("IRR");
    bytes32 internal constant USDT_ID = keccak256("USDT");
    bytes32 internal constant DAI_ID = keccak256("DAI");
    bytes32 internal constant DOTO_ID = keccak256("DOTO");
    bytes32 internal constant IRR_PER_USDT_ID = keccak256("IRR_PER_USDT");
    bytes32 internal constant IRR_PER_DAI_ID = keccak256("IRR_PER_DAI");
    bytes32 internal constant USDT_PER_DOTO_ID = keccak256("USDT_PER_DOTO");
    MockTomanSupply internal token;
    MockReservePriceOracle internal oracle;
    ReserveRegistry internal reserves;

    function setUp() public {
        vm.warp(1_700_000_000);
        token = new MockTomanSupply();
        oracle = new MockReservePriceOracle();
        reserves = new ReserveRegistry(address(this), address(token), address(this));
        reserves.setPriceOracle(address(oracle));
        reserves.setAggregateReserveCap(100_000_000 ether);
        oracle.setPrice(reserves.IRR_PER_USDT(), 1_000_000 ether, uint64(block.timestamp));
        oracle.setPrice(reserves.IRR_PER_DAI(), 1_000_000 ether, uint64(block.timestamp));
        oracle.setPrice(reserves.USDT_PER_DOTO(), 0.02 ether, uint64(block.timestamp));
    }

    function _config(
        ReserveRegistry.AssetKind kind,
        address assetAddress,
        uint8 decimals_,
        uint16 haircutBps,
        uint16 maxConcentrationBps,
        uint32 maxPriceAgeSeconds,
        uint256 maxQuantity,
        uint256 maxEligibleValueIrrWad,
        bytes32 pricePairId
    ) internal pure returns (ReserveRegistry.AssetConfig memory) {
        return ReserveRegistry.AssetConfig({
            kind: kind,
            assetAddress: assetAddress,
            decimals: decimals_,
            haircutBps: haircutBps,
            maxConcentrationBps: maxConcentrationBps,
            maxPriceAgeSeconds: maxPriceAgeSeconds,
            maxQuantity: maxQuantity,
            maxEligibleValueIrrWad: maxEligibleValueIrrWad,
            pricePairId: pricePairId,
            enabled: true
        });
    }

    function _configureIrr(uint16 concentrationBps, uint256 maxEligibleValue) internal {
        reserves.configureAsset(
            reserves.IRR(),
            _config(
                ReserveRegistry.AssetKind.Offchain,
                address(0),
                0,
                0,
                concentrationBps,
                0,
                type(uint128).max,
                maxEligibleValue,
                bytes32(0)
            )
        );
    }

    function _configureUsdt(uint16 concentrationBps, uint16 haircutBps, uint256 maxEligibleValue) internal {
        reserves.configureAsset(
            reserves.USDT(),
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(0x1001),
                6,
                haircutBps,
                concentrationBps,
                300,
                1_000_000_000e6,
                maxEligibleValue,
                reserves.IRR_PER_USDT()
            )
        );
    }

    function testAggregatesIRRAndUSDTAfterHaircutIntoTomanBacking() public {
        _configureIrr(10_000, type(uint256).max);
        _configureUsdt(10_000, 100, type(uint256).max);

        reserves.recordAssetIncrease(keccak256("irr-report"), reserves.IRR(), 2_000, keccak256("irr-evidence"));
        reserves.recordAssetIncrease(keccak256("usdt-report"), reserves.USDT(), 1e6, keccak256("usdt-evidence"));

        assertEq(reserves.aggregateEligibleBackingIrrWad(), 992_000 ether);
        assertEq(reserves.verifiedBacking(), 99_200 ether);
        assertEq(reserves.availableBacking(), 99_200 ether);
    }

    function testDaiUsesItsIndependentIRRPerDAIPair() public {
        reserves.configureAsset(
            reserves.DAI(),
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(0x2002),
                18,
                200,
                10_000,
                300,
                1_000_000 ether,
                type(uint256).max,
                reserves.IRR_PER_DAI()
            )
        );
        oracle.setPrice(reserves.IRR_PER_DAI(), 1_020_000 ether, uint64(block.timestamp));
        reserves.recordAssetIncrease(keccak256("dai-report"), reserves.DAI(), 1 ether, keccak256("dai-evidence"));

        assertEq(reserves.aggregateEligibleBackingIrrWad(), 999_600 ether);
        assertEq(reserves.verifiedBacking(), 99_960 ether);
    }

    function testDotoValueComposesUSDTPerDOTOAndIRRPerUSDT() public {
        reserves.configureAsset(
            reserves.DOTO(),
            _config(
                ReserveRegistry.AssetKind.Native,
                address(0),
                18,
                5_000,
                10_000,
                300,
                100_000 ether,
                type(uint256).max,
                reserves.USDT_PER_DOTO()
            )
        );
        reserves.recordAssetIncrease(keccak256("doto-report"), reserves.DOTO(), 1 ether, keccak256("doto-evidence"));

        (uint256 price, uint256 gross, uint256 eligible, uint64 observedAt) =
            reserves.assetValuation(reserves.DOTO());
        assertEq(price, 20_000 ether);
        assertEq(gross, 20_000 ether);
        assertEq(eligible, 10_000 ether);
        assertEq(observedAt, uint64(block.timestamp));
        assertEq(reserves.verifiedBacking(), 1_000 ether);
    }

    function testPerAssetValueCapLimitsEligibleBacking() public {
        _configureIrr(10_000, 800 ether);
        reserves.recordAssetIncrease(keccak256("irr-cap-report"), reserves.IRR(), 1_000, keccak256("irr-cap-evidence"));

        (,, uint256 eligible,) = reserves.assetValuation(reserves.IRR());
        assertEq(eligible, 800 ether);
        assertEq(reserves.verifiedBacking(), 80 ether);
    }

    function testAggregateReserveCapLimitsIssuanceCapacity() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.setAggregateReserveCap(500 ether);
        reserves.recordAssetIncrease(keccak256("irr-aggregate-report"), reserves.IRR(), 1_000, keccak256("evidence"));

        assertEq(reserves.aggregateEligibleBackingIrrWad(), 1_000 ether);
        assertEq(reserves.eligibleBackingIrrWad(), 500 ether);
        assertEq(reserves.verifiedBacking(), 50 ether);
    }

    function testConcentrationLimitRejectsExcessiveSingleAssetExposure() public {
        _configureIrr(6_000, type(uint256).max);
        _configureUsdt(6_000, 0, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("irr-concentration"), reserves.IRR(), 500, keccak256("irr-evidence"));

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.ConcentrationLimitExceeded.selector,
                reserves.USDT(),
                1_500 ether,
                1_200 ether
            )
        );
        reserves.recordAssetIncrease(keccak256("usdt-concentration"), reserves.USDT(), 1_500e6, keccak256("usdt-evidence"));
    }

    function testStalePricePreventsAssetValuationAndIssuanceCapacity() public {
        _configureUsdt(10_000, 0, type(uint256).max);
        oracle.setPrice(reserves.IRR_PER_USDT(), 1_000_000 ether, uint64(block.timestamp - 301));

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.StalePrice.selector,
                reserves.IRR_PER_USDT(),
                uint64(block.timestamp - 301)
            )
        );
        reserves.recordAssetIncrease(keccak256("stale-usdt"), reserves.USDT(), 1e6, keccak256("evidence"));
    }

    function testUSDTAssetRequiresConfiguredPriceOracle() public {
        ReserveRegistry withoutOracle = new ReserveRegistry(address(this), address(token), address(this));
        withoutOracle.setAggregateReserveCap(1_000_000 ether);
        withoutOracle.configureAsset(
            withoutOracle.USDT(),
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(0x1001),
                6,
                0,
                10_000,
                300,
                1_000_000e6,
                type(uint256).max,
                withoutOracle.IRR_PER_USDT()
            )
        );
        vm.expectRevert(ReserveRegistry.PriceOracleNotConfigured.selector);
        withoutOracle.recordAssetIncrease(keccak256("no-oracle"), withoutOracle.USDT(), 1e6, keccak256("evidence"));
    }

    function testReserveDecreaseCannotUndercollateralizeOutstandingSupply() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("irr-backing"), reserves.IRR(), 1_000, keccak256("evidence"));
        token.setSupply(90 ether);

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InsufficientBackingAfterReduction.selector,
                89 ether,
                90 ether
            )
        );
        reserves.recordAssetDecrease(keccak256("irr-reduction"), reserves.IRR(), 10, keccak256("reduction-evidence"));
    }

    function testAssetIdentityCannotBeChangedWhileQuantityIsRecorded() public {
        _configureUsdt(10_000, 0, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("usdt-identity"), reserves.USDT(), 1e6, keccak256("evidence"));

        vm.expectRevert(ReserveRegistry.AssetIdentityImmutable.selector);
        reserves.configureAsset(
            reserves.USDT(),
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(0x9999),
                6,
                0,
                10_000,
                300,
                1_000_000_000e6,
                type(uint256).max,
                reserves.IRR_PER_USDT()
            )
        );
    }

    function testDuplicateReserveReportIsRejectedAcrossAssets() public {
        _configureIrr(10_000, type(uint256).max);
        bytes32 reportId = keccak256("duplicate");
        reserves.recordAssetIncrease(reportId, reserves.IRR(), 100, keccak256("evidence"));

        vm.expectRevert(abi.encodeWithSelector(ReserveRegistry.DuplicateReport.selector, reportId));
        reserves.recordAssetIncrease(reportId, reserves.IRR(), 100, keccak256("second-evidence"));
    }

    function testAssetQuantityCannotBeReducedBelowRecordedBalance() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("irr-qty"), reserves.IRR(), 100, keccak256("evidence"));

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InsufficientAssetQuantity.selector,
                reserves.IRR(),
                101,
                100
            )
        );
        reserves.recordAssetDecrease(keccak256("irr-qty-down"), reserves.IRR(), 101, keccak256("down"));
    }

    function testDisabledAssetsCannotReceiveNewReserveReports() public {
        ReserveRegistry.AssetConfig memory config = _config(
            ReserveRegistry.AssetKind.Offchain,
            address(0),
            0,
            0,
            10_000,
            0,
            1_000_000,
            type(uint256).max,
            bytes32(0)
        );
        config.enabled = false;
        reserves.configureAsset(reserves.IRR(), config);

        vm.expectRevert(abi.encodeWithSelector(ReserveRegistry.AssetDisabled.selector, reserves.IRR()));
        reserves.recordAssetIncrease(keccak256("disabled"), reserves.IRR(), 10, keccak256("evidence"));
    }
}
