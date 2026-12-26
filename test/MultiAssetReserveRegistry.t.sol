// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {ReserveRegistry} from "../src/ReserveRegistry.sol";

contract MockTomanSupply {
    uint256 public totalSupply;
    function setSupply(uint256 value) external { totalSupply = value; }
}

contract MockReserveToken {
    uint8 public immutable decimals;
    constructor(uint8 decimals_) { decimals = decimals_; }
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
    MockReserveToken internal usdtToken;
    MockReserveToken internal daiToken;
    MockReserveToken internal alternateUsdtToken;
    ReserveRegistry internal reserves;

    function setUp() public {
        vm.warp(1_700_000_000);
        token = new MockTomanSupply();
        oracle = new MockReservePriceOracle();
        usdtToken = new MockReserveToken(6);
        daiToken = new MockReserveToken(18);
        alternateUsdtToken = new MockReserveToken(6);
        reserves = new ReserveRegistry(address(this), address(token), address(this));
        reserves.grantRole(reserves.REDEMPTION_CONTROLLER_ROLE(), address(this));
        reserves.setPriceOracle(address(oracle));
        reserves.setAggregateReserveCap(100_000_000 ether);
        oracle.setPrice(IRR_PER_USDT_ID, 1_000_000 ether, uint64(block.timestamp));
        oracle.setPrice(IRR_PER_DAI_ID, 1_000_000 ether, uint64(block.timestamp));
        oracle.setPrice(USDT_PER_DOTO_ID, 0.02 ether, uint64(block.timestamp));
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
            maxReportAgeSeconds: 1 days,
            maxQuantity: maxQuantity,
            maxEligibleValueIrrWad: maxEligibleValueIrrWad,
            pricePairId: pricePairId,
            enabled: true
        });
    }

    function _configureIrr(uint16 concentrationBps, uint256 maxEligibleValue) internal {
        reserves.configureAsset(
            IRR_ID,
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
            USDT_ID,
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(usdtToken),
                6,
                haircutBps,
                concentrationBps,
                300,
                1_000_000_000e6,
                maxEligibleValue,
                IRR_PER_USDT_ID
            )
        );
    }

    function testAggregatesIRRAndUSDTAfterHaircutIntoTomanBacking() public {
        _configureIrr(10_000, type(uint256).max);
        _configureUsdt(10_000, 100, type(uint256).max);

        reserves.recordAssetIncrease(keccak256("irr-report"), IRR_ID, 2_000, keccak256("irr-evidence"));
        reserves.recordAssetIncrease(keccak256("usdt-report"), USDT_ID, 1e6, keccak256("usdt-evidence"));

        assertEq(reserves.aggregateEligibleBackingIrrWad(), 992_000 ether);
        assertEq(reserves.verifiedBacking(), 992 ether);
        assertEq(reserves.availableBacking(), 992 ether);
    }

    function testDaiUsesItsIndependentIRRPerDAIPair() public {
        reserves.configureAsset(
            DAI_ID,
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(daiToken),
                18,
                200,
                10_000,
                300,
                1_000_000 ether,
                type(uint256).max,
                IRR_PER_DAI_ID
            )
        );
        oracle.setPrice(IRR_PER_DAI_ID, 1_020_000 ether, uint64(block.timestamp));
        reserves.recordAssetIncrease(keccak256("dai-report"), DAI_ID, 1 ether, keccak256("dai-evidence"));

        assertEq(reserves.aggregateEligibleBackingIrrWad(), 999_600 ether);
        assertEq(reserves.verifiedBacking(), 999.6 ether);
    }

    function testDotoValueComposesUSDTPerDOTOAndIRRPerUSDT() public {
        reserves.configureAsset(
            DOTO_ID,
            _config(
                ReserveRegistry.AssetKind.Native,
                address(0),
                18,
                5_000,
                10_000,
                300,
                100_000 ether,
                type(uint256).max,
                USDT_PER_DOTO_ID
            )
        );
        reserves.recordAssetIncrease(keccak256("doto-report"), DOTO_ID, 1 ether, keccak256("doto-evidence"));

        (uint256 price, uint256 gross, uint256 eligible, uint64 observedAt) =
            reserves.assetValuation(DOTO_ID);
        assertEq(price, 20_000 ether);
        assertEq(gross, 20_000 ether);
        assertEq(eligible, 10_000 ether);
        assertEq(observedAt, uint64(block.timestamp));
        assertEq(reserves.verifiedBacking(), 10 ether);
    }

    function testPerAssetValueCapLimitsEligibleBacking() public {
        _configureIrr(10_000, 800 ether);
        reserves.recordAssetIncrease(keccak256("irr-cap-report"), IRR_ID, 1_000, keccak256("irr-cap-evidence"));

        (,, uint256 eligible,) = reserves.assetValuation(IRR_ID);
        assertEq(eligible, 800 ether);
        assertEq(reserves.verifiedBacking(), 0.8 ether);
    }

    function testAggregateReserveCapLimitsIssuanceCapacity() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.setAggregateReserveCap(500 ether);
        reserves.recordAssetIncrease(keccak256("irr-aggregate-report"), IRR_ID, 1_000, keccak256("evidence"));

        assertEq(reserves.aggregateEligibleBackingIrrWad(), 1_000 ether);
        assertEq(reserves.eligibleBackingIrrWad(), 500 ether);
        assertEq(reserves.verifiedBacking(), 0.5 ether);
    }

    function testConcentrationLimitRejectsValuationButRecordsCustodySnapshot() public {
        _configureUsdt(6_000, 0, type(uint256).max);

        reserves.recordAssetIncrease(
            keccak256("usdt-concentration"),
            USDT_ID,
            1_500e6,
            keccak256("usdt-evidence")
        );

        (uint256 recordedQuantity,,) = reserves.assetBalances(USDT_ID);
        assertEq(recordedQuantity, 1_500e6, "custody snapshot must not be discarded");

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.ConcentrationLimitExceeded.selector,
                USDT_ID,
                1_500_000_000 ether,
                900_000_000 ether
            )
        );
        reserves.availableBacking();
    }

    function testStalePricePreventsValuationButDoesNotDiscardCustodySnapshot() public {
        _configureUsdt(10_000, 0, type(uint256).max);
        oracle.setPrice(IRR_PER_USDT_ID, 1_000_000 ether, uint64(block.timestamp - 301));

        reserves.recordAssetIncrease(
            keccak256("stale-usdt"),
            USDT_ID,
            1e6,
            keccak256("evidence")
        );
        (uint256 recordedQuantity,,) = reserves.assetBalances(USDT_ID);
        assertEq(recordedQuantity, 1e6, "attested quantity remains visible");

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.StalePrice.selector,
                IRR_PER_USDT_ID,
                uint64(block.timestamp - 301)
            )
        );
        reserves.availableBacking();
    }

    function testUSDTAssetRequiresConfiguredPriceOracle() public {
        ReserveRegistry withoutOracle = new ReserveRegistry(address(this), address(token), address(this));
        withoutOracle.setAggregateReserveCap(1_000_000 ether);
        withoutOracle.configureAsset(
            USDT_ID,
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(usdtToken),
                6,
                0,
                10_000,
                300,
                1_000_000e6,
                type(uint256).max,
                IRR_PER_USDT_ID
            )
        );
        withoutOracle.recordAssetIncrease(
            keccak256("no-oracle"),
            USDT_ID,
            1e6,
            keccak256("evidence")
        );
        (uint256 recordedQuantity,,) = withoutOracle.assetBalances(USDT_ID);
        assertEq(recordedQuantity, 1e6, "custody snapshot remains recorded without a configured price feed");

        vm.expectRevert(ReserveRegistry.PriceOracleNotConfigured.selector);
        withoutOracle.availableBacking();
    }

    function testReserveDecreaseRecordsShortfallAndBlocksFurtherIssuance() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("irr-backing"), IRR_ID, 1_000, keccak256("evidence"));
        token.setSupply(0.9 ether);

        reserves.recordAssetDecrease(
            keccak256("irr-reduction"),
            IRR_ID,
            110,
            keccak256("reduction-evidence")
        );

        (uint256 recordedQuantity,,) = reserves.assetBalances(IRR_ID);
        assertEq(recordedQuantity, 890, "actual reserve decrease must be recorded");
        assertEq(reserves.verifiedBacking(), 0.89 ether, "backing must reflect the lower attested amount");
        assertEq(reserves.availableBacking(), 0, "under-backed supply must block further issuance");
        assertFalse(reserves.isFullyBacked(), "the shortfall must remain visible");
    }

    function testTimestampBoundReserveSnapshotRejectsStaleObservation() public {
        _configureIrr(10_000, type(uint256).max);
        uint64 observedAt = uint64(block.timestamp - 1 days - 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.StaleReserveReport.selector,
                IRR_ID,
                observedAt,
                uint32(1 days)
            )
        );
        reserves.reconcileAssetBalanceAt(
            keccak256("stale-reserve-snapshot"),
            IRR_ID,
            500,
            keccak256("stale-custody-evidence"),
            observedAt
        );
    }

    function testStaleExistingReserveSnapshotBlocksIssuanceCapacity() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(
            keccak256("fresh-irr-snapshot"),
            IRR_ID,
            1_000,
            keccak256("fresh-custody-evidence")
        );

        (, uint64 storedAt,) = reserves.assetBalances(IRR_ID);
        assertEq(storedAt, uint64(block.timestamp), "fresh report timestamp should be stored exactly");
        vm.warp(block.timestamp + 1 days + 1);

        // The invariant under test is that stale custody data cannot contribute to backing.
        // The report timestamp is asserted above; the valuation path must fail closed.
        vm.expectRevert();
        reserves.availableBacking();
    }

    function testReconcileStoresSignedObservationTimestampNotSubmissionTime() public {
        _configureIrr(10_000, type(uint256).max);
        uint64 observedAt = uint64(block.timestamp - 120);
        bytes32 reportId = keccak256("timestamp-bound-report");

        reserves.reconcileAssetBalanceAt(
            reportId,
            IRR_ID,
            2_500,
            keccak256("timestamp-bound-evidence"),
            observedAt
        );

        (uint256 quantity, uint64 updatedAt, bytes32 lastReportId) = reserves.assetBalances(IRR_ID);
        assertEq(quantity, 2_500);
        assertEq(updatedAt, observedAt, "registry must retain the signed custody observation timestamp");
        assertEq(lastReportId, reportId);
    }

    function testOutOfOrderCustodySnapshotCannotOverwriteNewerBalance() public {
        _configureIrr(10_000, type(uint256).max);
        bytes32 firstReport = keccak256("newer-custody-report");
        reserves.recordAssetIncrease(
            firstReport,
            IRR_ID,
            1_000,
            keccak256("newer-evidence")
        );

        (, uint64 storedAt, bytes32 storedReportId) = reserves.assetBalances(IRR_ID);
        uint64 olderObservation = storedAt - 1;

        vm.expectRevert();
        reserves.reconcileAssetBalanceAt(
            keccak256("delayed-older-custody-report"),
            IRR_ID,
            10,
            keccak256("older-evidence"),
            olderObservation
        );

        (uint256 quantity, uint64 updatedAt, bytes32 lastReportId) = reserves.assetBalances(IRR_ID);
        assertEq(quantity, 1_000, "older snapshot must not overwrite the current reserve quantity");
        assertEq(updatedAt, storedAt, "older observation must not move custody time backwards");
        assertEq(lastReportId, storedReportId, "rejected snapshot must not replace report identity");
    }

    function testERC20AssetRejectsConfiguredDecimalsThatDifferFromTokenMetadata() public {
        ReserveRegistry.AssetConfig memory wrongDecimals = _config(
            ReserveRegistry.AssetKind.ERC20,
            address(usdtToken),
            18,
            0,
            10_000,
            300,
            1_000_000_000e6,
            type(uint256).max,
            IRR_PER_USDT_ID
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InvalidAssetMetadata.selector,
                address(usdtToken),
                uint8(18)
            )
        );
        reserves.configureAsset(USDT_ID, wrongDecimals);
    }

    function testERC20AssetRejectsAddressWithoutContractCode() public {
        ReserveRegistry.AssetConfig memory missingMetadata = _config(
            ReserveRegistry.AssetKind.ERC20,
            address(0x9999),
            6,
            0,
            10_000,
            300,
            1_000_000_000e6,
            type(uint256).max,
            IRR_PER_USDT_ID
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InvalidAssetMetadata.selector,
                address(0x9999),
                uint8(6)
            )
        );
        reserves.configureAsset(USDT_ID, missingMetadata);
    }

    function testStaleCustodyReportBlocksBackingUntilAttestorReconciles() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(
            keccak256("irr-initial-report"),
            IRR_ID,
            1_000,
            keccak256("initial-custody-evidence")
        );
        (, uint64 lastReportedAt,) = reserves.assetBalances(IRR_ID);

        vm.warp(block.timestamp + 1 days + 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.StaleReserveReport.selector,
                IRR_ID,
                lastReportedAt,
                uint32(1 days)
            )
        );
        reserves.availableBacking();

        reserves.reconcileAssetBalance(
            keccak256("irr-periodic-reconciliation"),
            IRR_ID,
            1_000,
            keccak256("fresh-full-balance-evidence")
        );
        (, uint64 reconciledAt,) = reserves.assetBalances(IRR_ID);
        assertEq(reconciledAt, uint64(block.timestamp));
        assertEq(reserves.availableBacking(), 1 ether);
    }

    function testRedemptionConsumptionDoesNotRefreshCustodyAttestationTimestamp() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(
            keccak256("irr-redemption-attestation"),
            IRR_ID,
            1_000,
            keccak256("custody-evidence")
        );
        bytes32 redemptionId = keccak256("reserved-redemption");
        reserves.reserveRedemptionBacking(redemptionId, IRR_ID, 100);
        (, uint64 lastAttestedAt,) = reserves.assetBalances(IRR_ID);

        vm.warp(block.timestamp + 1 days + 1);
        reserves.consumeRedemptionBacking(
            redemptionId,
            IRR_ID,
            100,
            keccak256("threshold-attested-payout")
        );

        (uint256 remaining, uint64 stillLastAttestedAt,) = reserves.assetBalances(IRR_ID);
        assertEq(remaining, 900);
        assertEq(stillLastAttestedAt, lastAttestedAt);
        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.StaleReserveReport.selector,
                IRR_ID,
                lastAttestedAt,
                uint32(1 days)
            )
        );
        reserves.eligibleBackingIrrWad();
    }

    function testRedemptionQuoteConvertsTomanToUSDTBaseUnitsAndLocksLiquidity() public {
        _configureUsdt(10_000, 0, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("usdt-for-redemption"), USDT_ID, 1e6, keccak256("usdt-evidence"));

        (uint256 payoutAmount, uint256 price, uint64 observedAt) =
            reserves.quoteRedemptionPayout(USDT_ID, 1 ether);
        assertEq(payoutAmount, 1_000);
        assertEq(price, 1_000_000 ether);
        assertEq(observedAt, uint64(block.timestamp));

        bytes32 redemptionId = keccak256("usdt-redemption");
        reserves.reserveRedemptionBacking(redemptionId, USDT_ID, payoutAmount);
        assertEq(reserves.reservedRedemptionQuantity(USDT_ID), 1_000);
        assertEq(reserves.availableAssetQuantity(USDT_ID), 1e6 - 1_000);

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InsufficientRedemptionLiquidity.selector,
                USDT_ID,
                999_001,
                999_000
            )
        );
        reserves.quoteRedemptionPayout(USDT_ID, 999_001 * 1e15);
    }

    function testRedemptionQuoteUsesDAIIndependentPriceAndRoundsDown() public {
        reserves.configureAsset(
            DAI_ID,
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(daiToken),
                18,
                0,
                10_000,
                300,
                1_000_000 ether,
                type(uint256).max,
                IRR_PER_DAI_ID
            )
        );
        oracle.setPrice(IRR_PER_DAI_ID, 1_020_000 ether, uint64(block.timestamp));
        reserves.recordAssetIncrease(keccak256("dai-for-redemption"), DAI_ID, 1 ether, keccak256("dai-evidence"));

        (uint256 payoutAmount, uint256 price,) =
            reserves.quoteRedemptionPayout(DAI_ID, 1 ether);
        assertEq(price, 1_020_000 ether);
        assertEq(payoutAmount, 980_392_156_862_745);
    }

    function testRedemptionQuoteComposesDOTOAndUSDTPrices() public {
        reserves.configureAsset(
            DOTO_ID,
            _config(
                ReserveRegistry.AssetKind.Native,
                address(0),
                18,
                5_000,
                10_000,
                300,
                100_000 ether,
                type(uint256).max,
                USDT_PER_DOTO_ID
            )
        );
        reserves.recordAssetIncrease(keccak256("doto-for-redemption"), DOTO_ID, 1 ether, keccak256("doto-evidence"));

        (uint256 payoutAmount, uint256 price, uint64 observedAt) =
            reserves.quoteRedemptionPayout(DOTO_ID, 1 ether);
        assertEq(price, 20_000 ether);
        assertEq(payoutAmount, 0.05 ether);
        assertEq(observedAt, uint64(block.timestamp));
    }

    function testRedemptionReservationMustMatchExactAssetAndAmountOnConsumption() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("irr-redemption-backing"), IRR_ID, 1_000, keccak256("evidence"));
        bytes32 redemptionId = keccak256("reserve-lock");
        reserves.reserveRedemptionBacking(redemptionId, IRR_ID, 100);

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.RedemptionReservationMismatch.selector,
                redemptionId
            )
        );
        reserves.consumeRedemptionBacking(
            redemptionId,
            IRR_ID,
            99,
            keccak256("wrong-amount")
        );

        reserves.consumeRedemptionBacking(
            redemptionId,
            IRR_ID,
            100,
            keccak256("payout-reference")
        );
        (uint256 remainingQuantity,,) = reserves.assetBalances(IRR_ID);
        assertEq(remainingQuantity, 900);
        assertEq(reserves.reservedRedemptionQuantity(IRR_ID), 0);
        assertEq(reserves.availableAssetQuantity(IRR_ID), 900);
    }

    function testReserveAttestorCannotReduceLockedRedemptionQuantity() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("irr-redemption-reserve"), IRR_ID, 1_000, keccak256("evidence"));
        reserves.reserveRedemptionBacking(keccak256("reserve-lock-down"), IRR_ID, 200);

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InsufficientAssetQuantity.selector,
                IRR_ID,
                801,
                800
            )
        );
        reserves.recordAssetDecrease(
            keccak256("reserve-decrease-over-lock"),
            IRR_ID,
            801,
            keccak256("decrease-evidence")
        );
    }

    function testAssetIdentityCannotBeChangedWhileQuantityIsRecorded() public {
        _configureUsdt(10_000, 0, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("usdt-identity"), USDT_ID, 1e6, keccak256("evidence"));

        vm.expectRevert(
            abi.encodeWithSelector(ReserveRegistry.AssetIdentityImmutable.selector, USDT_ID)
        );
        reserves.configureAsset(
            USDT_ID,
            _config(
                ReserveRegistry.AssetKind.ERC20,
                address(alternateUsdtToken),
                6,
                0,
                10_000,
                300,
                1_000_000_000e6,
                type(uint256).max,
                IRR_PER_USDT_ID
            )
        );
    }

    function testDuplicateReserveReportIsRejectedAcrossAssets() public {
        _configureIrr(10_000, type(uint256).max);
        bytes32 reportId = keccak256("duplicate");
        reserves.recordAssetIncrease(reportId, IRR_ID, 100, keccak256("evidence"));

        vm.expectRevert(abi.encodeWithSelector(ReserveRegistry.DuplicateReport.selector, reportId));
        reserves.recordAssetIncrease(reportId, IRR_ID, 100, keccak256("second-evidence"));
    }

    function testAssetQuantityCannotBeReducedBelowRecordedBalance() public {
        _configureIrr(10_000, type(uint256).max);
        reserves.recordAssetIncrease(keccak256("irr-qty"), IRR_ID, 100, keccak256("evidence"));

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InsufficientAssetQuantity.selector,
                IRR_ID,
                101,
                100
            )
        );
        reserves.recordAssetDecrease(keccak256("irr-qty-down"), IRR_ID, 101, keccak256("down"));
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
        reserves.configureAsset(IRR_ID, config);

        vm.expectRevert(abi.encodeWithSelector(ReserveRegistry.AssetDisabled.selector, IRR_ID));
        reserves.recordAssetIncrease(keccak256("disabled"), IRR_ID, 10, keccak256("evidence"));
    }
}
