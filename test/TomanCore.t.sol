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
        redemption = new RedemptionController(address(this), address(token), address(reserves), address(this));

        token.setIssuanceController(address(issuance));
        reserves.grantRole(reserves.REDEMPTION_CONTROLLER_ROLE(), address(redemption));
        reserves.setAggregateReserveCap(1_000_000_000 ether);
        reserves.configureAsset(
            reserves.IRR(),
            ReserveRegistry.AssetConfig({
                kind: ReserveRegistry.AssetKind.Offchain,
                assetAddress: address(0),
                decimals: 0,
                haircutBps: 0,
                maxConcentrationBps: 10_000,
                maxPriceAgeSeconds: 0,
                maxQuantity: type(uint128).max,
                maxEligibleValueIrrWad: type(uint256).max,
                pricePairId: bytes32(0),
                enabled: true
            })
        );
    }

    function _addBacking(uint256 amount, bytes32 reportId) internal {
        uint256 rialQuantity = (amount / 1 ether) * 10;
        reserves.recordAssetIncrease(
            reportId,
            reserves.IRR(),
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

    function testBackingCannotBeReducedBelowOutstandingSupply() public {
        _issueToAlice(100 ether);

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InsufficientBackingAfterReduction.selector,
                99 ether,
                100 ether
            )
        );
        reserves.recordAssetDecrease(
            keccak256("reduce-too-far"),
            reserves.IRR(),
            10,
            keccak256("reduction-evidence")
        );
    }

    function testLegacyRedemptionCompletionFailsClosedWithoutAssetSelection() public {
        _issueToAlice(100 ether);

        vm.startPrank(alice);
        token.approve(address(redemption), 40 ether);
        uint256 requestId = redemption.requestRedemption(40 ether);
        vm.stopPrank();

        assertEq(token.balanceOf(address(redemption)), 40 ether);
        assertEq(token.totalSupply(), 100 ether);

        bytes32 payoutHash = keccak256("bank-transfer-reference");
        vm.expectRevert(ReserveRegistry.AssetSpecificRedemptionRequired.selector);
        redemption.completeRedemption(requestId, payoutHash);

        assertEq(token.totalSupply(), 100 ether);
        assertEq(reserves.verifiedBacking(), 100 ether);
        assertEq(reserves.availableBacking(), 0);
        assertEq(redemption.payoutReferences(requestId), bytes32(0));
        (,,, RedemptionController.Status status) = redemption.requests(requestId);
        assertEq(uint256(status), uint256(RedemptionController.Status.Pending));
    }

    function testRequesterCanCancelPendingRedemption() public {
        _issueToAlice(25 ether);

        vm.startPrank(alice);
        token.approve(address(redemption), 10 ether);
        uint256 requestId = redemption.requestRedemption(10 ether);
        redemption.cancelRedemption(requestId);
        vm.stopPrank();

        assertEq(token.balanceOf(alice), 25 ether);
        assertEq(token.balanceOf(address(redemption)), 0);
        assertEq(reserves.verifiedBacking(), 25 ether);
        (,,, RedemptionController.Status status) = redemption.requests(requestId);
        assertEq(uint256(status), uint256(RedemptionController.Status.Cancelled));
    }

    function testOperatorCanRejectAndReturnEscrow() public {
        _issueToAlice(25 ether);

        vm.startPrank(alice);
        token.approve(address(redemption), 10 ether);
        uint256 requestId = redemption.requestRedemption(10 ether);
        vm.stopPrank();

        redemption.rejectRedemption(requestId);
        assertEq(token.balanceOf(alice), 25 ether);
        assertEq(token.balanceOf(address(redemption)), 0);
        assertEq(reserves.verifiedBacking(), 25 ether);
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
