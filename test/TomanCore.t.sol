// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {TomanToken} from "../src/TomanToken.sol";
import {ReserveRegistry} from "../src/ReserveRegistry.sol";
import {IssuanceController} from "../src/IssuanceController.sol";
import {RedemptionController} from "../src/RedemptionController.sol";

contract TomanCoreTest is Test {
    bytes32 internal constant IRR_ID = keccak256("IRR");
    bytes32 internal constant USDT_ID = keccak256("USDT");
    bytes32 internal constant DAI_ID = keccak256("DAI");
    bytes32 internal constant DOTO_ID = keccak256("DOTO");
    bytes32 internal constant IRR_PER_USDT_ID = keccak256("IRR_PER_USDT");
    bytes32 internal constant IRR_PER_DAI_ID = keccak256("IRR_PER_DAI");
    bytes32 internal constant USDT_PER_DOTO_ID = keccak256("USDT_PER_DOTO");
    TomanToken internal token;
    ReserveRegistry internal reserves;
    IssuanceController internal issuance;
    RedemptionController internal redemption;

    address internal alice;
    address internal pauser;
    address internal unpauser;

    function setUp() public {
        alice = makeAddr("alice");
        pauser = makeAddr("pauser");
        unpauser = makeAddr("unpauser");

        token = new TomanToken(address(this), pauser, unpauser);
        reserves = new ReserveRegistry(address(this), address(token), address(this));
        issuance = new IssuanceController(address(this), address(token), address(reserves), address(this));
        address[] memory settlementSigners = new address[](3);
        settlementSigners[0] = makeAddr("redemption-signer-1");
        settlementSigners[1] = makeAddr("redemption-signer-2");
        settlementSigners[2] = makeAddr("redemption-signer-3");
        redemption = new RedemptionController(
            address(this),
            address(token),
            address(reserves),
            settlementSigners,
            2
        );

        token.setIssuanceController(address(issuance));
        reserves.grantRole(reserves.REDEMPTION_CONTROLLER_ROLE(), address(redemption));
        reserves.setAggregateReserveCap(1_000_000_000 ether);
        reserves.configureAsset(
            IRR_ID,
            ReserveRegistry.AssetConfig({
                kind: ReserveRegistry.AssetKind.Offchain,
                assetAddress: address(0),
                decimals: 0,
                haircutBps: 0,
                maxConcentrationBps: 10_000,
                maxPriceAgeSeconds: 0,
                maxReportAgeSeconds: 1 days,
                maxQuantity: type(uint128).max,
                maxEligibleValueIrrWad: type(uint256).max,
                pricePairId: bytes32(0),
                enabled: true
            })
        );
    }

    function _addBacking(uint256 amount, bytes32 reportId) internal {
        uint256 rialQuantity = (amount / 1 ether) * 1_000;
        reserves.recordAssetIncrease(
            reportId,
            IRR_ID,
            rialQuantity,
            keccak256(abi.encode("evidence", reportId))
        );
    }

    function _issueToAlice(uint256 amount) internal {
        _addBacking(amount, keccak256(abi.encode("report", amount)));
        issuance.issue(keccak256(abi.encode("issuance", amount)), alice, amount);
    }

    function testCannotMintOutsideIssuanceController() public {
        vm.expectRevert(TomanToken.UnauthorizedMinter.selector);
        token.mint(alice, 1 ether);
    }

    function testIssuanceControllerCanOnlyBeSetOnce() public {
        vm.expectRevert(TomanToken.IssuanceControllerAlreadySet.selector);
        token.setIssuanceController(address(0xBEEF));
    }

    function testIssuanceCannotExceedAvailableBacking() public {
        _addBacking(1_000 ether, keccak256("reserve-1"));
        issuance.issue(keccak256("issue-1"), alice, 900 ether);

        vm.expectRevert(
            abi.encodeWithSelector(
                IssuanceController.InsufficientAvailableBacking.selector,
                101 ether,
                100 ether
            )
        );
        issuance.issue(keccak256("issue-2"), alice, 101 ether);
    }

    function testDuplicateReserveReportIsRejected() public {
        bytes32 reportId = keccak256("same-report");
        _addBacking(10 ether, reportId);

        vm.expectRevert(abi.encodeWithSelector(ReserveRegistry.DuplicateReport.selector, reportId));
        _addBacking(10 ether, reportId);
    }

    function testReserveDecreaseRecordsShortfallAndBlocksFurtherIssuance() public {
        _issueToAlice(100 ether);

        reserves.recordAssetDecrease(
            keccak256("reduce-too-far"),
            IRR_ID,
            10,
            keccak256("reduction-evidence")
        );

        (uint256 recordedQuantity,,) = reserves.assetBalances(IRR_ID);
        assertEq(recordedQuantity, 99_990, "the attested custody decrease must be recorded");
        assertEq(reserves.verifiedBacking(), 99.99 ether);
        assertEq(reserves.availableBacking(), 0, "under-backed supply must block new issuance");
        assertFalse(reserves.isFullyBacked());
    }

    function testGovernanceCanTightenAssetHaircutDuringBackingShortfall() public {
        _issueToAlice(100 ether);

        reserves.configureAsset(
            IRR_ID,
            ReserveRegistry.AssetConfig({
                kind: ReserveRegistry.AssetKind.Offchain,
                assetAddress: address(0),
                decimals: 0,
                haircutBps: 500,
                maxConcentrationBps: 10_000,
                maxPriceAgeSeconds: 0,
                maxReportAgeSeconds: 1 days,
                maxQuantity: type(uint128).max,
                maxEligibleValueIrrWad: type(uint256).max,
                pricePairId: bytes32(0),
                enabled: true
            })
        );

        assertEq(reserves.verifiedBacking(), 95 ether);
        assertEq(reserves.availableBacking(), 0);
        assertFalse(reserves.isFullyBacked());
    }

    function testGovernanceCanLowerAggregateReserveCapBelowOutstandingSupply() public {
        _issueToAlice(100 ether);

        reserves.setAggregateReserveCap(90_000 ether);

        assertEq(reserves.verifiedBacking(), 90 ether);
        assertEq(reserves.availableBacking(), 0);
        assertFalse(reserves.isFullyBacked());
    }

    function testRedemptionUsesThresholdSettlementSigners() public {
        assertEq(redemption.settlementThreshold(), 2);
        assertEq(redemption.settlementSignerCount(), 3);
    }

    function testRequesterCanCancelPendingRedemption() public {
        _issueToAlice(25 ether);

        vm.startPrank(alice);
        token.approve(address(redemption), 10 ether);
        uint256 requestId = redemption.requestRedemption(
            10 ether,
            IRR_ID,
            keccak256("beneficiary-commitment"),
            100,
            uint64(block.timestamp + 1 days)
        );
        redemption.cancelRedemption(requestId);
        vm.stopPrank();

        assertEq(token.balanceOf(alice), 25 ether);
        assertEq(token.balanceOf(address(redemption)), 0);
        assertEq(reserves.verifiedBacking(), 25 ether);
        (,,,,,,,,, RedemptionController.Status status) = redemption.requests(requestId);
        assertEq(uint256(status), uint256(RedemptionController.Status.Cancelled));
    }

    function testLegacySingleOperatorRoleIsNotPresent() public {
        assertFalse(redemption.hasRole(keccak256("REDEMPTION_OPERATOR_ROLE"), address(this)));
    }

    function testPauseStopsTransfers() public {
        _issueToAlice(10 ether);

        vm.prank(pauser);
        token.pause();

        vm.expectRevert();
        vm.prank(alice);
        token.transfer(address(0xBEEF), 1 ether);
    }

    function testPauserCannotUnpause() public {
        vm.prank(pauser);
        token.pause();

        vm.expectRevert();
        vm.prank(pauser);
        token.unpause();

        vm.prank(unpauser);
        token.unpause();
        assertFalse(token.paused());
    }
}
