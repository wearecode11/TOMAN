// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {OracleRegistry} from "../src/oracle/OracleRegistry.sol";
import {TomanPriceOracle} from "../src/oracle/TomanPriceOracle.sol";

contract TomanPriceOracleTest is Test {
    uint256 internal constant PK_A = 0xA11CE;
    uint256 internal constant PK_B = 0xB0B;
    uint256 internal constant PK_C = 0xCAFE;

    bytes32 internal constant PAIR = keccak256("IRR_PER_USDT");
    bytes32 internal constant SOURCE_A = bytes32(uint256(1));
    bytes32 internal constant SOURCE_B = bytes32(uint256(2));

    OracleRegistry internal registry;
    TomanPriceOracle internal oracle;
    address internal signerA;
    address internal signerB;
    address internal signerC;

    function setUp() public {
        signerA = vm.addr(PK_A);
        signerB = vm.addr(PK_B);
        signerC = vm.addr(PK_C);

        registry = new OracleRegistry(address(this), address(this));
        oracle = new TomanPriceOracle(address(this), address(this), registry);

        registry.setOracle(signerA, oracle.sourceClaimType(PAIR, SOURCE_A), true, 0);
        registry.setOracle(signerB, oracle.sourceClaimType(PAIR, SOURCE_B), true, 0);
        registry.setQuorumThreshold(oracle.sourceClaimType(PAIR, SOURCE_A), 1);
        registry.setQuorumThreshold(oracle.sourceClaimType(PAIR, SOURCE_B), 1);

        oracle.setPairConfig(
            PAIR,
            TomanPriceOracle.PairConfig({
                enabled: true,
                minSources: 2,
                maxAge: 300,
                maxFutureSkew: 15,
                maxDeviationBps: 1_000
            })
        );
    }

    function _report(bytes32 sourceId, uint256 price, uint64 nonce, bytes32 reportId)
        internal
        view
        returns (TomanPriceOracle.PriceReport memory report)
    {
        report = TomanPriceOracle.PriceReport({
            reportId: reportId,
            pairId: PAIR,
            sourceId: sourceId,
            priceWad: price,
            observedAt: uint64(block.timestamp),
            validUntil: uint64(block.timestamp + 120),
            nonce: nonce
        });
    }

    function _signature(TomanPriceOracle.PriceReport memory report, uint256 privateKey)
        internal
        view
        returns (bytes memory signature)
    {
        bytes32 signedDigest = oracle.digest(report);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, signedDigest);
        return abi.encodePacked(r, s, v);
    }

    function _twoSourceBatch(uint256 priceA, uint256 priceB, uint64 nonce)
        internal
        view
        returns (
            TomanPriceOracle.PriceReport[] memory reports,
            address[][] memory signers,
            bytes[][] memory signatures
        )
    {
        reports = new TomanPriceOracle.PriceReport[](2);
        signers = new address[][](2);
        signatures = new bytes[][](2);

        reports[0] = _report(SOURCE_A, priceA, nonce, keccak256(abi.encode("report-a", nonce)));
        reports[1] = _report(SOURCE_B, priceB, nonce, keccak256(abi.encode("report-b", nonce)));

        signers[0] = new address[](1);
        signers[0][0] = signerA;
        signatures[0] = new bytes[](1);
        signatures[0][0] = _signature(reports[0], PK_A);

        signers[1] = new address[](1);
        signers[1][0] = signerB;
        signatures[1] = new bytes[](1);
        signatures[1][0] = _signature(reports[1], PK_B);
    }

    function testAcceptsTwoSourcesAndUsesMedian() external {
        (TomanPriceOracle.PriceReport[] memory reports, address[][] memory signers, bytes[][] memory signatures) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);

        (bool accepted, uint256 price) = oracle.submitReports(PAIR, reports, signers, signatures);
        assertTrue(accepted);
        assertEq(price, 1_001_000e18);

        (uint256 storedPrice, uint64 observedAt) = oracle.getPrice(PAIR);
        assertEq(storedPrice, 1_001_000e18);
        assertEq(observedAt, uint64(block.timestamp));
    }

    function testRejectsInsufficientSourceCount() external {
        TomanPriceOracle.PriceReport[] memory reports = new TomanPriceOracle.PriceReport[](1);
        address[][] memory signers = new address[][](1);
        bytes[][] memory signatures = new bytes[][](1);
        reports[0] = _report(SOURCE_A, 1_000_000e18, 1, keccak256("single-source"));
        signers[0] = new address[](1);
        signers[0][0] = signerA;
        signatures[0] = new bytes[](1);
        signatures[0][0] = _signature(reports[0], PK_A);

        vm.expectRevert(
            abi.encodeWithSelector(TomanPriceOracle.InsufficientSources.selector, uint256(1), uint256(2))
        );
        oracle.submitReports(PAIR, reports, signers, signatures);
    }

    function testRejectsReplayOfSourceReport() external {
        (TomanPriceOracle.PriceReport[] memory reports, address[][] memory signers, bytes[][] memory signatures) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        oracle.submitReports(PAIR, reports, signers, signatures);

        vm.expectRevert(
            abi.encodeWithSelector(TomanPriceOracle.DuplicateReport.selector, reports[0].reportId)
        );
        oracle.submitReports(PAIR, reports, signers, signatures);
    }

    function testStaleReportIsRejected() external {
        (TomanPriceOracle.PriceReport[] memory reports, address[][] memory signers, bytes[][] memory signatures) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        vm.warp(block.timestamp + 301);

        vm.expectRevert(TomanPriceOracle.InvalidReport.selector);
        oracle.submitReports(PAIR, reports, signers, signatures);
    }

    function testReportExpiryMustFollowObservationTime() external {
        vm.warp(1_000);
        (TomanPriceOracle.PriceReport[] memory reports, address[][] memory signers, bytes[][] memory signatures) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        reports[0].observedAt = 1_010;
        reports[0].validUntil = 1_005;
        signatures[0][0] = _signature(reports[0], PK_A);

        vm.expectRevert(TomanPriceOracle.InvalidReport.selector);
        oracle.submitReports(PAIR, reports, signers, signatures);
    }

    function testFutureReportBeyondAllowedSkewIsRejected() external {
        TomanPriceOracle.PriceReport[] memory reports = new TomanPriceOracle.PriceReport[](2);
        address[][] memory signers = new address[][](2);
        bytes[][] memory signatures = new bytes[][](2);
        reports[0] = _report(SOURCE_A, 1_000_000e18, 1, keccak256("future-a"));
        reports[1] = _report(SOURCE_B, 1_000_000e18, 1, keccak256("future-b"));
        reports[0].observedAt = uint64(block.timestamp + 16);
        reports[0].validUntil = uint64(block.timestamp + 100);
        reports[1].observedAt = uint64(block.timestamp + 16);
        reports[1].validUntil = uint64(block.timestamp + 100);

        signers[0] = new address[](1);
        signers[0][0] = signerA;
        signatures[0] = new bytes[](1);
        signatures[0][0] = _signature(reports[0], PK_A);
        signers[1] = new address[](1);
        signers[1][0] = signerB;
        signatures[1] = new bytes[](1);
        signatures[1][0] = _signature(reports[1], PK_B);

        vm.expectRevert(TomanPriceOracle.InvalidReport.selector);
        oracle.submitReports(PAIR, reports, signers, signatures);
    }

    function testLargeDeviationTriggersCircuitBreakerAndPreservesLastPrice() external {
        (TomanPriceOracle.PriceReport[] memory first, address[][] memory firstSigners, bytes[][] memory firstSigs) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        oracle.submitReports(PAIR, first, firstSigners, firstSigs);

        (TomanPriceOracle.PriceReport[] memory second, address[][] memory secondSigners, bytes[][] memory secondSigs) =
            _twoSourceBatch(1_200_000e18, 1_202_000e18, 2);
        (bool accepted, uint256 resultingPrice) =
            oracle.submitReports(PAIR, second, secondSigners, secondSigs);

        assertFalse(accepted);
        assertEq(resultingPrice, 1_001_000e18);
        assertTrue(oracle.circuitBroken(PAIR));
        assertEq(oracle.lastPriceWad(PAIR), 1_001_000e18);

        vm.expectRevert(
            abi.encodeWithSelector(TomanPriceOracle.CircuitBreakerActive.selector, PAIR)
        );
        oracle.getPrice(PAIR);
    }

    function testResetCircuitBreakerRequiresFreshBaseline() external {
        (TomanPriceOracle.PriceReport[] memory first, address[][] memory firstSigners, bytes[][] memory firstSigs) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        oracle.submitReports(PAIR, first, firstSigners, firstSigs);

        (TomanPriceOracle.PriceReport[] memory second, address[][] memory secondSigners, bytes[][] memory secondSigs) =
            _twoSourceBatch(1_200_000e18, 1_202_000e18, 2);
        oracle.submitReports(PAIR, second, secondSigners, secondSigs);

        oracle.resetCircuitBreaker(PAIR);
        assertFalse(oracle.circuitBroken(PAIR));
        assertEq(oracle.lastPriceWad(PAIR), 0);

        (TomanPriceOracle.PriceReport[] memory third, address[][] memory thirdSigners, bytes[][] memory thirdSigs) =
            _twoSourceBatch(1_200_000e18, 1_202_000e18, 3);
        (bool accepted, uint256 price) = oracle.submitReports(PAIR, third, thirdSigners, thirdSigs);
        assertTrue(accepted);
        assertEq(price, 1_201_000e18);
    }

    function testSameSignerCannotRepresentTwoSourcesInOneUpdate() external {
        registry.setOracle(signerA, oracle.sourceClaimType(PAIR, SOURCE_B), true, 0);
        (TomanPriceOracle.PriceReport[] memory reports, address[][] memory signers, bytes[][] memory signatures) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        signers[1][0] = signerA;
        signatures[1][0] = _signature(reports[1], PK_A);

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanPriceOracle.SignerBoundToDifferentSource.selector, signerA, SOURCE_A, SOURCE_B
            )
        );
        oracle.submitReports(PAIR, reports, signers, signatures);
    }

    function testSignerCannotSwitchSourceAcrossSeparateUpdates() external {
        (TomanPriceOracle.PriceReport[] memory first, address[][] memory firstSigners, bytes[][] memory firstSigs) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        oracle.submitReports(PAIR, first, firstSigners, firstSigs);

        registry.setOracle(signerB, oracle.sourceClaimType(PAIR, SOURCE_A), true, 0);
        registry.setOracle(signerA, oracle.sourceClaimType(PAIR, SOURCE_B), true, 0);

        (TomanPriceOracle.PriceReport[] memory second, address[][] memory secondSigners, bytes[][] memory secondSigs) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 2);
        secondSigners[0][0] = signerB;
        secondSigs[0][0] = _signature(second[0], PK_B);
        secondSigners[1][0] = signerA;
        secondSigs[1][0] = _signature(second[1], PK_A);

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanPriceOracle.SignerBoundToDifferentSource.selector,
                signerB,
                SOURCE_B,
                SOURCE_A
            )
        );
        oracle.submitReports(PAIR, second, secondSigners, secondSigs);
    }

    function testRejectsUnregisteredSourceSigner() external {
        (TomanPriceOracle.PriceReport[] memory reports, address[][] memory signers, bytes[][] memory signatures) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        signers[0][0] = signerC;
        signatures[0][0] = _signature(reports[0], PK_C);

        vm.expectRevert(
            abi.encodeWithSelector(
                OracleRegistry.OracleNotAuthorized.selector,
                signerC,
                oracle.sourceClaimType(PAIR, SOURCE_A)
            )
        );
        oracle.submitReports(PAIR, reports, signers, signatures);
    }

    function testGetPriceFailsWhenObservationExpires() external {
        (TomanPriceOracle.PriceReport[] memory reports, address[][] memory signers, bytes[][] memory signatures) =
            _twoSourceBatch(1_000_000e18, 1_002_000e18, 1);
        oracle.submitReports(PAIR, reports, signers, signatures);

        vm.warp(block.timestamp + 301);
        vm.expectRevert(
            abi.encodeWithSelector(
                TomanPriceOracle.PriceStale.selector, PAIR, uint64(block.timestamp - 301)
            )
        );
        oracle.getPrice(PAIR);
    }
}
