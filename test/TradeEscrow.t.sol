// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {TradeFactory} from "../src/commerce/TradeFactory.sol";
import {TradeEscrow} from "../src/commerce/TradeEscrow.sol";

contract MockToman is ERC20 {
    constructor() ERC20("Iranian Toman", "TOMAN") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract TradeEscrowTest is Test {
    uint256 internal constant BUYER_KEY = 0xB0B;
    uint256 internal constant SELLER_KEY = 0xA11CE;
    uint256 internal constant ARBITRATOR_KEY = 0xCAFE;
    uint256 internal constant DELIVERY_ATTESTOR_KEY = 0xD311;

    MockToman internal token;
    TradeFactory internal factory;
    address internal buyer;
    address internal seller;
    address internal arbitrator;
    address internal deliveryAttestor;
    address internal relayer;

    function setUp() public {
        buyer = vm.addr(BUYER_KEY);
        seller = vm.addr(SELLER_KEY);
        arbitrator = vm.addr(ARBITRATOR_KEY);
        deliveryAttestor = vm.addr(DELIVERY_ATTESTOR_KEY);
        relayer = makeAddr("public-relayer");

        token = new MockToman();
        factory = new TradeFactory(address(this), address(token));
    }

    function _terms() internal view returns (TradeFactory.TradeTerms memory terms) {
        uint128[] memory amounts = new uint128[](2);
        amounts[0] = 40 ether;
        amounts[1] = 60 ether;
        terms = TradeFactory.TradeTerms({
            seller: seller,
            arbitrator: arbitrator,
            deliveryAttestor: deliveryAttestor,
            totalAmount: 100 ether,
            fundingDeadline: uint64(block.timestamp + 2 days),
            refundAfter: uint64(block.timestamp + 3 days),
            agreementHash: keccak256("offchain-agreement-v1"),
            milestoneAmounts: amounts,
            signatureDeadline: uint64(block.timestamp + 2 days)
        });
    }

    function _signature(
        uint256 privateKey,
        bytes32 digest
    ) internal returns (bytes memory signature) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        signature = abi.encodePacked(r, s, v);
    }

    function _createTrade() internal returns (TradeEscrow escrow) {
        TradeFactory.TradeTerms memory terms = _terms();
        uint256 tradeId = factory.nextTradeId();
        bytes32 digest = factory.tradeAgreementDigest(tradeId, buyer, terms);
        bytes memory sellerSignature = _signature(SELLER_KEY, digest);

        vm.prank(buyer);
        (, address escrowAddress) = factory.createTrade(terms, sellerSignature);
        escrow = TradeEscrow(escrowAddress);
    }

    function _deliveryProof(
        TradeEscrow escrow,
        uint256 milestoneId,
        bytes32 evidenceHash
    ) internal returns (uint64 deliveredAt, uint64 validUntil, bytes memory signature) {
        deliveredAt = uint64(block.timestamp);
        validUntil = uint64(block.timestamp + 1 days);
        bytes32 digest = escrow.deliveryAttestationDigest(milestoneId, evidenceHash, deliveredAt, validUntil);
        signature = _signature(DELIVERY_ATTESTOR_KEY, digest);
    }

    function _requestRelease(TradeEscrow escrow, uint256 milestoneId, bytes32 evidenceHash) internal {
        (uint64 deliveredAt, uint64 validUntil, bytes memory signature) =
            _deliveryProof(escrow, milestoneId, evidenceHash);
        vm.prank(seller);
        escrow.requestMilestoneRelease(milestoneId, evidenceHash, deliveredAt, validUntil, signature);
    }

    function _fund(TradeEscrow escrow) internal {
        token.mint(buyer, 100 ether);
        vm.startPrank(buyer);
        token.approve(address(escrow), 100 ether);
        escrow.fund();
        vm.stopPrank();
    }

    function testFactoryCreatesAnIsolatedCloneWithPinnedImplementation() public {
        TradeEscrow first = _createTrade();
        TradeEscrow second = _createTrade();

        assertTrue(address(first) != address(second));
        assertEq(first.FACTORY(), address(factory));
        assertEq(first.factory(), address(factory));
        assertEq(address(first.tomanToken()), address(token));
        assertEq(first.buyer(), buyer);
        assertEq(first.seller(), seller);
        assertEq(first.arbitrator(), arbitrator);
        assertEq(first.deliveryAttestor(), deliveryAttestor);
        assertEq(first.totalAmount(), 100 ether);
        assertTrue(first.fundingDeadline() > block.timestamp);
        assertEq(first.refundAfter(), first.fundingDeadline() + 1 days);
        assertEq(first.milestoneCount(), 2);
        assertEq(factory.tradeEscrow(1), address(first));
        assertEq(factory.tradeEscrow(2), address(second));
        assertEq(uint256(first.state()), uint256(TradeEscrow.State.Created));
    }

    function testSellerSignatureIsBoundToBuyerAndTradeId() public {
        TradeFactory.TradeTerms memory terms = _terms();
        bytes32 digest = factory.tradeAgreementDigest(1, buyer, terms);
        bytes memory signature = _signature(SELLER_KEY, digest);

        vm.expectRevert(TradeFactory.InvalidSellerSignature.selector);
        vm.prank(makeAddr("different-buyer"));
        factory.createTrade(terms, signature);

        vm.prank(buyer);
        factory.createTrade(terms, signature);

        vm.expectRevert(TradeFactory.InvalidSellerSignature.selector);
        vm.prank(buyer);
        factory.createTrade(terms, signature);
    }

    function testFactoryRejectsMilestonesThatDoNotEqualTradeAmount() public {
        TradeFactory.TradeTerms memory terms = _terms();
        terms.milestoneAmounts[1] = 59 ether;

        vm.expectRevert(TradeFactory.InvalidMilestoneAmounts.selector);
        vm.prank(buyer);
        factory.createTrade(terms, bytes(""));
    }

    function testFactoryRejectsRefundBeforeFundingWindowAndChallengeBuffer() public {
        TradeFactory.TradeTerms memory terms = _terms();
        terms.refundAfter = terms.fundingDeadline + 12 hours;

        vm.expectRevert(TradeFactory.InvalidTradeTerms.selector);
        vm.prank(buyer);
        factory.createTrade(terms, bytes(""));
    }

    function testFundingMustOccurBeforeTheSellerSignedFundingDeadline() public {
        TradeEscrow escrow = _createTrade();
        token.mint(buyer, 100 ether);
        vm.prank(buyer);
        token.approve(address(escrow), 100 ether);

        uint64 fundingDeadline = escrow.fundingDeadline();
        vm.warp(uint256(fundingDeadline) + 1);
        vm.expectRevert(
            abi.encodeWithSelector(TradeEscrow.FundingDeadlinePassed.selector, fundingDeadline)
        );
        vm.prank(buyer);
        escrow.fund();

        assertEq(uint256(escrow.state()), uint256(TradeEscrow.State.Created));
        vm.prank(seller);
        escrow.cancelUnfunded();
        assertEq(uint256(escrow.state()), uint256(TradeEscrow.State.Cancelled));
    }

    function testFundingIsBuyerOnlyAndExactAmount() public {
        TradeEscrow escrow = _createTrade();
        token.mint(seller, 100 ether);
        vm.startPrank(seller);
        token.approve(address(escrow), 100 ether);
        vm.expectRevert(TradeEscrow.UnauthorizedParty.selector);
        escrow.fund();
        vm.stopPrank();

        _fund(escrow);
        assertEq(token.balanceOf(address(escrow)), 100 ether);
        assertEq(escrow.totalFunded(), 100 ether);
        assertEq(escrow.remainingBalance(), 100 ether);
        assertEq(uint256(escrow.state()), uint256(TradeEscrow.State.Funded));

        (uint256 liabilities, uint256 balance, bool solvent) = escrow.accountingInvariant();
        assertEq(liabilities, 100 ether);
        assertEq(balance, 100 ether);
        assertTrue(solvent);
    }

    function testUnfundedTradeCanBeCancelledByEitherParty() public {
        TradeEscrow escrow = _createTrade();
        vm.prank(seller);
        escrow.cancelUnfunded();
        assertEq(uint256(escrow.state()), uint256(TradeEscrow.State.Cancelled));

        vm.expectRevert(abi.encodeWithSelector(TradeEscrow.InvalidState.selector, TradeEscrow.State.Cancelled));
        vm.prank(buyer);
        escrow.fund();
    }

    function testMilestoneReleaseRequiresTheAgreedAttestorsTradeBoundSignature() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);
        bytes32 evidenceHash = keccak256("carrier-signed-proof");
        (uint64 deliveredAt, uint64 validUntil, bytes memory signature) =
            _deliveryProof(escrow, 1, evidenceHash);

        bytes memory tamperedMilestone = _signature(
            DELIVERY_ATTESTOR_KEY,
            escrow.deliveryAttestationDigest(2, evidenceHash, deliveredAt, validUntil)
        );
        vm.expectRevert(TradeEscrow.InvalidDeliveryAttestation.selector);
        vm.prank(seller);
        escrow.requestMilestoneRelease(1, evidenceHash, deliveredAt, validUntil, tamperedMilestone);

        bytes memory wrongAttestor = _signature(
            ARBITRATOR_KEY,
            escrow.deliveryAttestationDigest(1, evidenceHash, deliveredAt, validUntil)
        );
        vm.expectRevert(TradeEscrow.InvalidDeliveryAttestation.selector);
        vm.prank(seller);
        escrow.requestMilestoneRelease(1, evidenceHash, deliveredAt, validUntil, wrongAttestor);

        vm.prank(seller);
        escrow.requestMilestoneRelease(1, evidenceHash, deliveredAt, validUntil, signature);
        TradeEscrow.Milestone memory item = escrow.milestone(1);
        assertEq(item.deliveryEvidenceHash, evidenceHash);
        assertEq(item.deliveredAt, deliveredAt);
        assertEq(item.deliveryAttestationDigest, escrow.deliveryAttestationDigest(1, evidenceHash, deliveredAt, validUntil));
        assertEq(uint256(item.status), uint256(TradeEscrow.MilestoneStatus.ReleasePending));
    }

    function testHistoricalDeliveryCanBeAttestedWithinThirtyDays() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);
        vm.warp(40 days);
        uint64 deliveredAt = uint64(block.timestamp - 15 days);
        uint64 validUntil = uint64(block.timestamp + 1 days);
        bytes32 evidenceHash = keccak256("historical-carrier-proof");
        bytes32 digest = escrow.deliveryAttestationDigest(1, evidenceHash, deliveredAt, validUntil);
        bytes memory signature = _signature(DELIVERY_ATTESTOR_KEY, digest);

        vm.prank(seller);
        escrow.requestMilestoneRelease(1, evidenceHash, deliveredAt, validUntil, signature);

        TradeEscrow.Milestone memory item = escrow.milestone(1);
        assertEq(item.deliveredAt, deliveredAt);
        assertEq(item.deliveryEvidenceHash, evidenceHash);
        assertEq(uint256(item.status), uint256(TradeEscrow.MilestoneStatus.ReleasePending));
    }

    function testDeliveryAttestationRejectsFutureStaleAndExpiredProofs() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);
        bytes32 evidenceHash = keccak256("carrier-proof");

        uint64 futureDeliveredAt = uint64(block.timestamp + 1);
        uint64 futureValidUntil = futureDeliveredAt + 1 days;
        bytes memory futureSignature = _signature(
            DELIVERY_ATTESTOR_KEY,
            escrow.deliveryAttestationDigest(1, evidenceHash, futureDeliveredAt, futureValidUntil)
        );
        vm.expectRevert(
            abi.encodeWithSelector(TradeEscrow.DeliveryAttestationFromFuture.selector, futureDeliveredAt)
        );
        vm.prank(seller);
        escrow.requestMilestoneRelease(1, evidenceHash, futureDeliveredAt, futureValidUntil, futureSignature);

        vm.warp(40 days);
        uint64 staleDeliveredAt = uint64(block.timestamp - 31 days);
        uint64 staleValidUntil = staleDeliveredAt + 1 days;
        bytes memory staleSignature = _signature(
            DELIVERY_ATTESTOR_KEY,
            escrow.deliveryAttestationDigest(1, evidenceHash, staleDeliveredAt, staleValidUntil)
        );
        vm.expectRevert(
            abi.encodeWithSelector(TradeEscrow.DeliveryAttestationStale.selector, staleDeliveredAt)
        );
        vm.prank(seller);
        escrow.requestMilestoneRelease(1, evidenceHash, staleDeliveredAt, staleValidUntil, staleSignature);
    }

    function testMilestoneCannotBeReleasedBeforeTwentyFourHours() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);

        _requestRelease(escrow, 1, keccak256("delivery-proof-1"));
        TradeEscrow.Milestone memory item = escrow.milestone(1);
        assertEq(uint256(item.status), uint256(TradeEscrow.MilestoneStatus.ReleasePending));

        vm.warp(uint256(item.releaseAt) - 1);
        vm.expectRevert(
            abi.encodeWithSelector(TradeEscrow.ReleaseDelayActive.selector, item.releaseAt)
        );
        vm.prank(relayer);
        escrow.finalizeMilestoneRelease(1);

        vm.warp(item.releaseAt);
        vm.prank(relayer);
        escrow.finalizeMilestoneRelease(1);

        assertEq(escrow.claimable(seller), 40 ether);
        assertEq(escrow.remainingBalance(), 60 ether);
        assertEq(token.balanceOf(address(escrow)), 100 ether);

        vm.prank(seller);
        escrow.claim();
        assertEq(token.balanceOf(seller), 40 ether);
        assertEq(token.balanceOf(address(escrow)), 60 ether);

        (uint256 liabilities, uint256 balance, bool solvent) = escrow.accountingInvariant();
        assertEq(liabilities, 60 ether);
        assertEq(balance, 60 ether);
        assertTrue(solvent);
    }

    function testBuyerConfirmationDoesNotBypassChallengeDelay() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);

        _requestRelease(escrow, 1, keccak256("delivery-proof"));
        vm.prank(buyer);
        escrow.confirmMilestoneDelivery(1, keccak256("buyer-confirmation"));

        TradeEscrow.Milestone memory item = escrow.milestone(1);
        vm.expectRevert(
            abi.encodeWithSelector(TradeEscrow.ReleaseDelayActive.selector, item.releaseAt)
        );
        escrow.finalizeMilestoneRelease(1);

        vm.warp(item.releaseAt);
        escrow.finalizeMilestoneRelease(1);
        assertEq(escrow.claimable(seller), 40 ether);
    }

    function testDisputeFreezesMilestoneAndArbitratorSplitHasItsOwnDelay() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);

        _requestRelease(escrow, 1, keccak256("disputed-delivery"));
        vm.prank(buyer);
        escrow.raiseDispute(keccak256("buyer-dispute-evidence"));

        vm.expectRevert(abi.encodeWithSelector(TradeEscrow.InvalidState.selector, TradeEscrow.State.Disputed));
        escrow.finalizeMilestoneRelease(1);

        vm.expectRevert(TradeEscrow.UnauthorizedArbitrator.selector);
        vm.prank(relayer);
        escrow.resolveDispute(30 ether, 70 ether, keccak256("award"));

        vm.prank(arbitrator);
        escrow.resolveDispute(30 ether, 70 ether, keccak256("arbitration-award"));

        vm.expectRevert();
        escrow.finalizeDisputeResolution();

        vm.warp(block.timestamp + 24 hours);
        vm.prank(relayer);
        escrow.finalizeDisputeResolution();

        assertEq(escrow.claimable(seller), 30 ether);
        assertEq(escrow.claimable(buyer), 70 ether);
        assertEq(escrow.remainingBalance(), 0);
        assertEq(uint256(escrow.state()), uint256(TradeEscrow.State.Resolved));

        vm.prank(seller);
        escrow.claim();
        vm.prank(buyer);
        escrow.claim();
        assertEq(token.balanceOf(seller), 30 ether);
        assertEq(token.balanceOf(buyer), 70 ether);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testMutualSignedResolutionWorksWithoutArbitratorExecution() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);
        vm.prank(buyer);
        escrow.raiseDispute(keccak256("dispute"));

        uint128 sellerAward = 55 ether;
        uint128 buyerRefund = 45 ether;
        bytes32 decisionHash = keccak256("mutual-resolution");
        uint64 deadline = uint64(block.timestamp + 1 days);
        bytes32 digest = escrow.mutualResolutionDigest(
            sellerAward,
            buyerRefund,
            decisionHash,
            0,
            deadline
        );
        bytes memory buyerSignature = _signature(BUYER_KEY, digest);
        bytes memory sellerSignature = _signature(SELLER_KEY, digest);

        vm.prank(relayer);
        escrow.submitMutualResolution(
            sellerAward,
            buyerRefund,
            decisionHash,
            deadline,
            buyerSignature,
            sellerSignature
        );

        vm.warp(block.timestamp + 24 hours);
        escrow.finalizeDisputeResolution();

        assertEq(escrow.claimable(seller), sellerAward);
        assertEq(escrow.claimable(buyer), buyerRefund);
        assertEq(escrow.resolutionNonce(), 1);
    }

    function testRefundRequiresAgreedTimeAndTwentyFourHourChallengePeriod() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);

        vm.warp(escrow.refundAfter());
        vm.prank(buyer);
        escrow.requestRefund(keccak256("refund-evidence"));

        uint64 executeAt = escrow.refundExecuteAt();
        vm.expectRevert(
            abi.encodeWithSelector(TradeEscrow.RefundDelayActive.selector, executeAt)
        );
        escrow.finalizeRefund();

        vm.warp(executeAt);
        vm.prank(relayer);
        escrow.finalizeRefund();

        assertEq(escrow.claimable(buyer), 100 ether);
        assertEq(uint256(escrow.state()), uint256(TradeEscrow.State.Refunded));
        vm.prank(buyer);
        escrow.claim();
        assertEq(token.balanceOf(buyer), 100 ether);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function testSellerCanDisputeRefundBeforeItFinalizes() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);

        vm.warp(escrow.refundAfter());
        vm.prank(buyer);
        escrow.requestRefund(keccak256("buyer-refund-evidence"));
        vm.prank(seller);
        escrow.raiseDispute(keccak256("seller-dispute-evidence"));

        vm.warp(block.timestamp + 24 hours);
        vm.expectRevert(abi.encodeWithSelector(TradeEscrow.InvalidState.selector, TradeEscrow.State.Disputed));
        escrow.finalizeRefund();

        vm.prank(arbitrator);
        escrow.resolveDispute(50 ether, 50 ether, keccak256("split-award"));
        uint64 resolutionAt = escrow.resolutionExecuteAt();
        vm.warp(resolutionAt);
        escrow.finalizeDisputeResolution();
        assertEq(escrow.claimable(seller), 50 ether);
        assertEq(escrow.claimable(buyer), 50 ether);
    }

    function testOnlyBeneficiaryCanWithdrawTheirOwnClaim() public {
        TradeEscrow escrow = _createTrade();
        _fund(escrow);
        _requestRelease(escrow, 1, keccak256("proof"));
        TradeEscrow.Milestone memory item = escrow.milestone(1);
        vm.warp(item.releaseAt);
        escrow.finalizeMilestoneRelease(1);

        vm.expectRevert(TradeEscrow.NothingToClaim.selector);
        vm.prank(relayer);
        escrow.claim();

        vm.prank(seller);
        escrow.claim();
        assertEq(token.balanceOf(seller), 40 ether);
    }

    function testFactoryPauseStopsOnlyNewTradeCreation() public {
        TradeEscrow existing = _createTrade();
        _fund(existing);

        factory.pauseCreation();
        assertTrue(factory.paused());

        TradeFactory.TradeTerms memory terms = _terms();
        bytes32 digest = factory.tradeAgreementDigest(factory.nextTradeId(), buyer, terms);
        bytes memory signature = _signature(SELLER_KEY, digest);
        vm.expectRevert();
        vm.prank(buyer);
        factory.createTrade(terms, signature);

        // Existing escrow remains independently usable while new trade creation is paused.
        _requestRelease(existing, 1, keccak256("proof"));
        assertEq(uint256(existing.state()), uint256(TradeEscrow.State.InProgress));

        factory.unpauseCreation();
        assertFalse(factory.paused());
    }
}
