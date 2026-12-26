// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {TomanToken} from "../src/TomanToken.sol";
import {ReserveRegistry} from "../src/ReserveRegistry.sol";
import {IssuanceController} from "../src/IssuanceController.sol";
import {RedemptionController} from "../src/RedemptionController.sol";

contract RedemptionSettlementTest is Test {
    bytes32 internal constant IRR_ID = keccak256("IRR");

    TomanToken internal token;
    ReserveRegistry internal reserves;
    IssuanceController internal issuance;
    RedemptionController internal redemption;

    address internal alice;
    address internal pauser;
    address internal unpauser;

    uint256[3] internal signerKeys;
    address[3] internal signerAddresses;

    function setUp() public {
        vm.warp(1_700_000_000);
        alice = makeAddr("redemption-alice");
        pauser = makeAddr("redemption-pauser");
        unpauser = makeAddr("redemption-unpauser");

        signerKeys[0] = 101;
        signerKeys[1] = 202;
        signerKeys[2] = 303;

        address[] memory signers = new address[](3);
        for (uint256 i; i < 3; ++i) {
            signerAddresses[i] = vm.addr(signerKeys[i]);
            signers[i] = signerAddresses[i];
        }

        token = new TomanToken(address(this), pauser, unpauser);
        reserves = new ReserveRegistry(address(this), address(token), address(this));
        issuance = new IssuanceController(address(this), address(token), address(reserves), address(this));
        redemption = new RedemptionController(address(this), address(token), address(reserves), signers, 2);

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

        reserves.recordAssetIncrease(
            keccak256("initial-rial-custody"),
            IRR_ID,
            100_000,
            keccak256("initial-rial-evidence")
        );
        issuance.issue(keccak256("initial-issuance"), alice, 100 ether);
        assertEq(token.balanceOf(alice), 100 ether);
    }

    function _request10Toman() internal returns (uint256 requestId) {
        vm.startPrank(alice);
        token.approve(address(redemption), 10 ether);
        requestId = redemption.requestRedemption(
            10 ether,
            IRR_ID,
            keccak256("private-beneficiary-commitment"),
            10_000,
            uint64(block.timestamp + 1 days)
        );
        vm.stopPrank();
    }

    function _signatures(bytes32 digest, uint256 keyA, uint256 keyB)
        internal
        returns (bytes[] memory signatures)
    {
        address signerA = vm.addr(keyA);
        address signerB = vm.addr(keyB);
        if (signerB < signerA) {
            (keyA, keyB) = (keyB, keyA);
        }

        signatures = new bytes[](2);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(keyA, digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(keyB, digest);
        signatures[0] = abi.encodePacked(r1, s1, v1);
        signatures[1] = abi.encodePacked(r2, s2, v2);
    }

    function _startProcessing(uint256 requestId) internal {
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        bytes32 digest = redemption.processingApprovalDigest(requestId, validUntil, nonce);
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);
        redemption.startProcessing(requestId, validUntil, nonce, signatures);
    }

    function _complete(
        uint256 requestId,
        bytes32 payoutReferenceHash
    ) internal {
        _completeAt(requestId, payoutReferenceHash, uint64(block.timestamp));
    }

    function _completeAt(
        uint256 requestId,
        bytes32 payoutReferenceHash,
        uint64 payoutCompletedAt
    ) internal {
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        bytes32 digest = redemption.payoutAttestationDigest(
            requestId,
            payoutReferenceHash,
            payoutCompletedAt,
            validUntil,
            nonce
        );
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);
        redemption.completeRedemption(
            requestId,
            payoutReferenceHash,
            payoutCompletedAt,
            validUntil,
            nonce,
            signatures
        );
    }

    function testRequestLocksExactIRRPayoutAndPreventsOverbooking() public {
        uint256 first = _request10Toman();
        assertEq(token.balanceOf(alice), 90 ether);
        assertEq(token.balanceOf(address(redemption)), 10 ether);
        assertEq(reserves.reservedRedemptionQuantity(IRR_ID), 10_000);
        assertEq(reserves.availableAssetQuantity(IRR_ID), 90_000);

        (,,, uint256 payoutAmount,,,,,, RedemptionController.Status status) = redemption.requests(first);
        assertEq(payoutAmount, 10_000);
        assertEq(uint256(status), uint256(RedemptionController.Status.Pending));

        vm.startPrank(alice);
        token.approve(address(redemption), 91 ether);
        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InsufficientRedemptionLiquidity.selector,
                IRR_ID,
                91_000,
                90_000
            )
        );
        redemption.requestRedemption(
            91 ether,
            IRR_ID,
            keccak256("another-beneficiary"),
            91_000,
            uint64(block.timestamp + 1 days)
        );
        vm.stopPrank();
    }

    function testProcessingRequiresThresholdAndPreventsRequesterCancellation() public {
        uint256 requestId = _request10Toman();
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        bytes32 digest = redemption.processingApprovalDigest(requestId, validUntil, nonce);
        bytes[] memory oneSignature = new bytes[](1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKeys[0], digest);
        oneSignature[0] = abi.encodePacked(r, s, v);

        vm.expectRevert(
            abi.encodeWithSelector(
                RedemptionController.InsufficientSignatures.selector,
                1,
                2
            )
        );
        redemption.startProcessing(requestId, validUntil, nonce, oneSignature);

        _startProcessing(requestId);
        vm.expectRevert(
            abi.encodeWithSelector(RedemptionController.RequestNotCancellable.selector, requestId)
        );
        vm.prank(alice);
        redemption.cancelRedemption(requestId);
    }

    function testSuccessfulPayoutAtomicallyBurnsTomanAndConsumesSelectedReserveAsset() public {
        uint256 requestId = _request10Toman();
        _startProcessing(requestId);
        bytes32 payoutHash = keccak256("private-bank-transfer-proof");

        _complete(requestId, payoutHash);

        assertEq(token.totalSupply(), 90 ether);
        assertEq(token.balanceOf(address(redemption)), 0);
        (uint256 remainingReserveQuantity,,) = reserves.assetBalances(IRR_ID);
        assertEq(remainingReserveQuantity, 90_000);
        assertEq(reserves.reservedRedemptionQuantity(IRR_ID), 0);
        assertEq(reserves.availableBacking(), 0);
        assertEq(redemption.payoutReferences(requestId), payoutHash);
        (,,,,,,,,, RedemptionController.Status status) = redemption.requests(requestId);
        assertEq(uint256(status), uint256(RedemptionController.Status.Completed));
    }

    function testPayoutCannotCompleteBeforeProcessingApproval() public {
        uint256 requestId = _request10Toman();
        bytes32 payoutHash = keccak256("payout-before-processing");
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 payoutCompletedAt = uint64(block.timestamp);
        bytes32 digest = redemption.payoutAttestationDigest(
            requestId,
            payoutHash,
            payoutCompletedAt,
            validUntil,
            nonce
        );
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);

        vm.expectRevert(
            abi.encodeWithSelector(RedemptionController.RequestNotProcessing.selector, requestId)
        );
        redemption.completeRedemption(
            requestId,
            payoutHash,
            payoutCompletedAt,
            validUntil,
            nonce,
            signatures
        );
    }

    function testPayoutProofMayBeSubmittedAfterExpiryWhenPaymentHappenedBeforeDeadline() public {
        uint256 requestId = _request10Toman();
        _startProcessing(requestId);

        (,,,,,,,, uint64 expiresAt,) = redemption.requests(requestId);
        uint64 paymentTime = expiresAt - 30;
        vm.warp(uint256(expiresAt) + 60);

        _completeAt(
            requestId,
            keccak256("payout-made-before-expiry"),
            paymentTime
        );

        assertEq(token.totalSupply(), 90 ether);
        assertEq(reserves.reservedRedemptionQuantity(IRR_ID), 0);
        (,,,,,,,,, RedemptionController.Status status) = redemption.requests(requestId);
        assertEq(uint256(status), uint256(RedemptionController.Status.Completed));
    }

    function testPayoutTimestampAfterRequestExpiryIsRejected() public {
        uint256 requestId = _request10Toman();
        _startProcessing(requestId);

        (,,,,,,,, uint64 expiresAt,) = redemption.requests(requestId);
        vm.warp(uint256(expiresAt) + 1);

        uint64 payoutCompletedAt = uint64(block.timestamp);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        bytes32 payoutHash = keccak256("payout-after-expiry");
        bytes32 digest = redemption.payoutAttestationDigest(
            requestId,
            payoutHash,
            payoutCompletedAt,
            validUntil,
            nonce
        );
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);

        vm.expectRevert(
            abi.encodeWithSelector(
                RedemptionController.InvalidPayoutTimestamp.selector,
                payoutCompletedAt
            )
        );
        redemption.completeRedemption(
            requestId,
            payoutHash,
            payoutCompletedAt,
            validUntil,
            nonce,
            signatures
        );
    }

    function testPayoutReferenceCannotBeReusedAcrossRequests() public {
        uint256 first = _request10Toman();
        _startProcessing(first);
        bytes32 payoutHash = keccak256("one-private-payout-reference");
        _complete(first, payoutHash);

        vm.startPrank(alice);
        token.approve(address(redemption), 5 ether);
        uint256 second = redemption.requestRedemption(
            5 ether,
            IRR_ID,
            keccak256("second-beneficiary"),
            5_000,
            uint64(block.timestamp + 1 days)
        );
        vm.stopPrank();

        _startProcessing(second);
        uint64 nonce = redemption.nextAttestationNonce(second);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        uint64 payoutCompletedAt = uint64(block.timestamp);
        bytes32 digest = redemption.payoutAttestationDigest(
            second,
            payoutHash,
            payoutCompletedAt,
            validUntil,
            nonce
        );
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);

        vm.expectRevert(
            abi.encodeWithSelector(
                RedemptionController.DuplicatePayoutReference.selector,
                payoutHash
            )
        );
        redemption.completeRedemption(
            second,
            payoutHash,
            payoutCompletedAt,
            validUntil,
            nonce,
            signatures
        );
    }

    function testRejectionRequiresThresholdAndReturnsEscrowAndReserveLock() public {
        uint256 requestId = _request10Toman();
        bytes32 reasonHash = keccak256("compliance-rejected");
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        bytes32 digest = redemption.rejectionAttestationDigest(requestId, reasonHash, validUntil, nonce);
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);

        redemption.rejectRedemption(requestId, reasonHash, validUntil, nonce, signatures);

        assertEq(token.balanceOf(alice), 100 ether);
        assertEq(token.balanceOf(address(redemption)), 0);
        assertEq(reserves.reservedRedemptionQuantity(IRR_ID), 0);
        assertEq(reserves.availableAssetQuantity(IRR_ID), 100_000);
        (,,,,,,,,, RedemptionController.Status status) = redemption.requests(requestId);
        assertEq(uint256(status), uint256(RedemptionController.Status.Rejected));
    }

    function testRequesterCanOpenDisputeAndQuorumCanRejectIt() public {
        uint256 requestId = _request10Toman();
        _startProcessing(requestId);

        vm.prank(alice);
        redemption.openDispute(requestId, keccak256("beneficiary-raised-dispute"));

        (,,,,,,,,, RedemptionController.Status disputedStatus) = redemption.requests(requestId);
        assertEq(uint256(disputedStatus), uint256(RedemptionController.Status.Disputed));

        bytes32 reasonHash = keccak256("payout-not-executed");
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        bytes32 digest = redemption.rejectionAttestationDigest(requestId, reasonHash, validUntil, nonce);
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);
        redemption.rejectRedemption(requestId, reasonHash, validUntil, nonce, signatures);

        assertEq(token.balanceOf(alice), 100 ether);
        assertEq(reserves.reservedRedemptionQuantity(IRR_ID), 0);
        (,,,,,,,,, RedemptionController.Status finalStatus) = redemption.requests(requestId);
        assertEq(uint256(finalStatus), uint256(RedemptionController.Status.Rejected));
    }

    function testDisputedRequestCanCompleteWithThresholdPayoutAttestation() public {
        uint256 requestId = _request10Toman();
        _startProcessing(requestId);

        vm.prank(alice);
        redemption.openDispute(requestId, keccak256("status-inquiry"));

        bytes32 payoutHash = keccak256("verified-payout-after-dispute");
        _complete(requestId, payoutHash);

        assertEq(token.totalSupply(), 90 ether);
        (,,,,,,,,, RedemptionController.Status finalStatus) = redemption.requests(requestId);
        assertEq(uint256(finalStatus), uint256(RedemptionController.Status.Completed));
    }

    function testRequesterCanCancelPendingRequestAndReleaseReservedPayout() public {
        uint256 requestId = _request10Toman();

        vm.prank(alice);
        redemption.cancelRedemption(requestId);

        assertEq(token.balanceOf(alice), 100 ether);
        assertEq(reserves.reservedRedemptionQuantity(IRR_ID), 0);
        assertEq(reserves.availableAssetQuantity(IRR_ID), 100_000);
        (,,,,,,,,, RedemptionController.Status status) = redemption.requests(requestId);
        assertEq(uint256(status), uint256(RedemptionController.Status.Cancelled));
    }

    function testExpiredProcessingRequiresThresholdRejectionBeforeRefund() public {
        uint256 requestId = _request10Toman();
        _startProcessing(requestId);

        vm.warp(block.timestamp + 1 days + 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                RedemptionController.ProcessingRequiresThresholdResolution.selector,
                requestId
            )
        );
        redemption.expireRedemption(requestId);

        bytes32 reasonHash = keccak256("no-payment-confirmed-after-timeout");
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        bytes32 digest = redemption.rejectionAttestationDigest(requestId, reasonHash, validUntil, nonce);
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);
        redemption.rejectRedemption(requestId, reasonHash, validUntil, nonce, signatures);

        assertEq(token.balanceOf(alice), 100 ether);
        assertEq(token.balanceOf(address(redemption)), 0);
        assertEq(reserves.reservedRedemptionQuantity(IRR_ID), 0);
        assertEq(reserves.availableAssetQuantity(IRR_ID), 100_000);
        (,,,,,,,,, RedemptionController.Status status) = redemption.requests(requestId);
        assertEq(uint256(status), uint256(RedemptionController.Status.Rejected));
    }

    function testExpiredOrStalePayoutAttestationCannotStartProcessing() public {
        uint256 requestId = _request10Toman();
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 validUntil = uint64(block.timestamp - 1);
        bytes32 digest = redemption.processingApprovalDigest(requestId, validUntil, nonce);
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);

        vm.expectRevert(
            abi.encodeWithSelector(RedemptionController.AttestationExpired.selector, validUntil)
        );
        redemption.startProcessing(requestId, validUntil, nonce, signatures);
    }

    function testWrongAttestationNonceIsRejected() public {
        uint256 requestId = _request10Toman();
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        uint64 wrongNonce = 2;
        bytes32 digest = redemption.processingApprovalDigest(requestId, validUntil, wrongNonce);
        bytes[] memory signatures = _signatures(digest, signerKeys[0], signerKeys[1]);

        vm.expectRevert(
            abi.encodeWithSelector(
                RedemptionController.InvalidAttestationNonce.selector,
                wrongNonce,
                1
            )
        );
        redemption.startProcessing(requestId, validUntil, wrongNonce, signatures);
    }

    function testUnauthorizedSignersCannotApproveProcessing() public {
        uint256 requestId = _request10Toman();
        uint64 nonce = redemption.nextAttestationNonce(requestId);
        uint64 validUntil = uint64(block.timestamp + 1 hours);
        bytes32 digest = redemption.processingApprovalDigest(requestId, validUntil, nonce);

        bytes[] memory signatures = new bytes[](2);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(404, digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(505, digest);
        address unauthorized1 = vm.addr(404);
        address unauthorized2 = vm.addr(505);
        if (unauthorized2 < unauthorized1) {
            signatures[0] = abi.encodePacked(r2, s2, v2);
            signatures[1] = abi.encodePacked(r1, s1, v1);
        } else {
            signatures[0] = abi.encodePacked(r1, s1, v1);
            signatures[1] = abi.encodePacked(r2, s2, v2);
        }

        vm.expectRevert();
        redemption.startProcessing(requestId, validUntil, nonce, signatures);
    }

    function testCannotAttestorWithdrawReserveQuantityLockedForRedemption() public {
        _request10Toman();

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveRegistry.InsufficientAssetQuantity.selector,
                IRR_ID,
                90_001,
                90_000
            )
        );
        reserves.recordAssetDecrease(
            keccak256("attempt-to-withdraw-reserved-amount"),
            IRR_ID,
            90_001,
            keccak256("unauthorized-reserve-reduction")
        );
    }

    function testCannotChangeSettlementThresholdBelowTwoOrAboveSignerCount() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                RedemptionController.InvalidSettlementThreshold.selector,
                1,
                3
            )
        );
        redemption.setSettlementThreshold(1);

        vm.expectRevert(
            abi.encodeWithSelector(
                RedemptionController.InvalidSettlementThreshold.selector,
                4,
                3
            )
        );
        redemption.setSettlementThreshold(4);
    }
}
