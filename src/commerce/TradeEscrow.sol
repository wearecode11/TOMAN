// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title TOMAN TradeEscrow
/// @notice One trade's isolated TOMAN custody, milestone release, dispute and refund state machine.
contract TradeEscrow is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant RELEASE_DELAY = 24 hours;
    uint64 public constant REFUND_DELAY = 24 hours;
    uint64 public constant RESOLUTION_DELAY = 24 hours;
    uint64 public constant MAX_DELIVERY_ATTESTATION_AGE = 30 days;
    uint64 public constant MAX_DELIVERY_SIGNATURE_LIFETIME = 7 days;
    uint256 public constant MAX_MILESTONES = 32;
    uint256 public constant MAX_DELIVERY_REVIEWERS = 5;

    bytes32 public constant DELIVERY_ATTESTATION_TYPEHASH = keccak256(
        "DeliveryAttestation(uint256 tradeId,uint256 milestoneId,bytes32 evidenceHash,uint64 deliveredAt,uint64 validUntil)"
    );
    bytes32 public constant DELIVERY_REVIEW_TYPEHASH = keccak256(
        "DeliveryReview(uint256 tradeId,uint256 milestoneId,bytes32 evidenceHash,bytes32 attestationDigest,address reviewer,uint64 deliveredAt,uint64 validUntil)"
    );
    bytes32 public constant MUTUAL_RESOLUTION_TYPEHASH = keccak256(
        "MutualResolution(uint256 tradeId,uint128 sellerAward,uint128 buyerRefund,bytes32 decisionHash,uint256 nonce,uint64 deadline)"
    );

    address public immutable FACTORY;
    bool private initialized;

    enum State {
        Uninitialized,
        Created,
        Funded,
        InProgress,
        Disputed,
        Settled,
        Refunded,
        Resolved,
        Cancelled
    }

    enum MilestoneStatus {
        Pending,
        ReleasePending,
        Released
    }

    struct DeliveryReviewData {
        uint256 milestoneId;
        bytes32 evidenceHash;
        bytes32 attestationDigest;
        uint64 deliveredAt;
        uint64 validUntil;
    }

    struct DeliveryReviewRequest {
        uint256 milestoneId;
        bytes32 evidenceHash;
        uint64 deliveredAt;
        uint64 validUntil;
        bytes attestorSignature;
        address[] reviewers;
        bytes[] reviewerSignatures;
    }

    struct InitializationParams {
        address token;
        uint256 tradeId;
        address buyer;
        address seller;
        address arbitrator;
        address deliveryAttestor;
        uint128 totalAmount;
        uint64 fundingDeadline;
        uint64 refundAfter;
        bytes32 agreementHash;
        bytes32 agreementDigest;
        uint128[] milestoneAmounts;
        address[] deliveryReviewers;
        uint8 deliveryReviewQuorum;
    }

    struct Milestone {
        uint128 amount;
        uint64 releaseAt;
        bytes32 deliveryEvidenceHash;
        bytes32 deliveryAttestationDigest;
        uint64 deliveredAt;
        bytes32 buyerConfirmationHash;
        MilestoneStatus status;
        bool buyerConfirmed;
    }

    IERC20 public tomanToken;
    uint256 public tradeId;
    address public factory;
    address public buyer;
    address public seller;
    address public arbitrator;
    address public deliveryAttestor;
    uint8 public deliveryReviewQuorum;
    address[] private _deliveryReviewers;
    mapping(address reviewer => bool allowed) public isDeliveryReviewer;
    mapping(uint256 milestoneId => address[] reviewers) private _milestoneReviewers;
    uint128 public totalAmount;
    uint128 public totalFunded;
    uint128 public remainingBalance;
    uint256 public totalAllocated;
    uint256 public totalClaimable;
    uint256 public totalClaimed;
    uint64 public fundingDeadline;
    uint64 public refundAfter;
    bytes32 public agreementHash;
    bytes32 public agreementDigest;
    State public state;

    Milestone[] private _milestones;
    mapping(address account => uint256 amount) public claimable;

    bool public refundPending;
    uint64 public refundExecuteAt;
    bytes32 public refundEvidenceHash;

    bytes32 public disputeEvidenceHash;
    bool public resolutionPending;
    uint64 public resolutionExecuteAt;
    uint128 public resolutionSellerAward;
    uint128 public resolutionBuyerRefund;
    bytes32 public resolutionDecisionHash;
    uint256 public resolutionNonce;

    error UnauthorizedFactory();
    error AlreadyInitialized();
    error InvalidInitialization();
    error UnauthorizedParty();
    error UnauthorizedArbitrator();
    error InvalidState(State current);
    error InvalidMilestone(uint256 milestoneId);
    error InvalidEvidenceHash();
    error ReleaseDelayActive(uint64 executeAt);
    error RefundNotAvailable(uint64 availableAt);
    error RefundDelayActive(uint64 executeAt);
    error PendingMilestoneRelease();
    error NoRefundPending();
    error DisputeAlreadyOpen();
    error NoDisputeOpen();
    error InvalidDisputeResolution();
    error ResolutionDelayActive(uint64 executeAt);
    error MutualResolutionSignatureInvalid();
    error MutualResolutionExpired(uint64 deadline);
    error NothingToClaim();
    error IncorrectFundingAmount(uint256 expected, uint256 received);
    error AccountingInvariantBroken(uint256 expected, uint256 actual);
    error FundingDeadlinePassed(uint64 deadline);
    error TimestampOverflow();
    error InvalidDeliveryAttestation();
    error DeliveryAttestationExpired(uint64 validUntil);
    error DeliveryAttestationStale(uint64 deliveredAt);
    error DeliveryAttestationFromFuture(uint64 deliveredAt);
    error InvalidDeliveryReviewers();
    error InvalidDeliveryReview();

    event TradeInitialized(
        uint256 indexed tradeId,
        address indexed buyer,
        address indexed seller,
        address arbitrator,
        address deliveryAttestor,
        uint256 totalAmount,
        uint64 fundingDeadline,
        uint64 refundAfter,
        bytes32 agreementHash,
        bytes32 agreementDigest
    );
    event TradeFunded(uint256 indexed tradeId, address indexed buyer, uint256 amount);
    event TradeCancelled(uint256 indexed tradeId, address indexed by);
    event MilestoneReleaseRequested(
        uint256 indexed tradeId,
        uint256 indexed milestoneId,
        address indexed seller,
        uint256 amount,
        uint64 deliveredAt,
        uint64 releaseAt,
        bytes32 evidenceHash,
        bytes32 attestationDigest
    );
    event MilestoneReviewerQuorumAccepted(
        uint256 indexed tradeId,
        uint256 indexed milestoneId,
        bytes32 reviewerSetHash,
        uint8 reviewerCount
    );
    event MilestoneReviewAccepted(
        uint256 indexed tradeId,
        uint256 indexed milestoneId,
        address indexed reviewer,
        bytes32 reviewDigest
    );
    event MilestoneBuyerConfirmed(
        uint256 indexed tradeId,
        uint256 indexed milestoneId,
        bytes32 confirmationHash
    );
    event MilestoneReleased(
        uint256 indexed tradeId,
        uint256 indexed milestoneId,
        uint256 amount,
        address indexed beneficiary
    );
    event RefundRequested(
        uint256 indexed tradeId,
        uint256 amount,
        uint64 executeAt,
        bytes32 evidenceHash
    );
    event RefundFinalized(uint256 indexed tradeId, uint256 amount, address indexed beneficiary);
    event DisputeOpened(uint256 indexed tradeId, address indexed openedBy, bytes32 evidenceHash);
    event DisputeResolutionProposed(
        uint256 indexed tradeId,
        address indexed authority,
        uint256 sellerAward,
        uint256 buyerRefund,
        uint64 executeAt,
        bytes32 decisionHash,
        bool mutualConsent
    );
    event DisputeResolved(
        uint256 indexed tradeId,
        uint256 sellerAward,
        uint256 buyerRefund,
        bytes32 decisionHash
    );
    event FundsClaimed(uint256 indexed tradeId, address indexed beneficiary, uint256 amount);

    modifier onlyFactory() {
        if (msg.sender != FACTORY) revert UnauthorizedFactory();
        _;
    }

    modifier onlyBuyer() {
        if (msg.sender != buyer) revert UnauthorizedParty();
        _;
    }

    modifier onlyParty() {
        if (msg.sender != buyer && msg.sender != seller) revert UnauthorizedParty();
        _;
    }

    constructor() EIP712("TOMAN Trade Escrow", "1") {
        FACTORY = msg.sender;
        // The implementation itself cannot be initialized; clones have independent zeroed storage.
        initialized = true;
    }

    /// @notice Called atomically by the canonical TradeFactory immediately after cloning.
    function initialize(InitializationParams calldata params) external onlyFactory {
        if (initialized) revert AlreadyInitialized();
        if (
            params.token == address(0) ||
            params.token.code.length == 0 ||
            params.tradeId == 0 ||
            params.buyer == address(0) ||
            params.seller == address(0) ||
            params.arbitrator == address(0) ||
            params.deliveryAttestor == address(0) ||
            params.buyer == params.seller ||
            params.buyer == params.arbitrator ||
            params.seller == params.arbitrator ||
            params.deliveryAttestor == params.buyer ||
            params.deliveryAttestor == params.seller ||
            params.deliveryAttestor == params.arbitrator ||
            params.totalAmount == 0 ||
            params.fundingDeadline < block.timestamp + RELEASE_DELAY ||
            uint256(params.refundAfter) < uint256(params.fundingDeadline) + REFUND_DELAY ||
            params.agreementHash == bytes32(0) ||
            params.agreementDigest == bytes32(0) ||
            params.milestoneAmounts.length == 0 ||
            params.milestoneAmounts.length > MAX_MILESTONES ||
            params.deliveryReviewers.length == 0 ||
            params.deliveryReviewers.length > MAX_DELIVERY_REVIEWERS ||
            params.deliveryReviewQuorum == 0 ||
            params.deliveryReviewQuorum > params.deliveryReviewers.length
        ) revert InvalidInitialization();

        _initializeDeliveryReviewers(params);
        uint256 totalMilestones = _initializeMilestones(params.milestoneAmounts);
        if (totalMilestones != params.totalAmount) revert InvalidInitialization();

        initialized = true;
        tomanToken = IERC20(params.token);
        tradeId = params.tradeId;
        factory = msg.sender;
        buyer = params.buyer;
        seller = params.seller;
        arbitrator = params.arbitrator;
        deliveryAttestor = params.deliveryAttestor;
        deliveryReviewQuorum = params.deliveryReviewQuorum;
        totalAmount = params.totalAmount;
        fundingDeadline = params.fundingDeadline;
        refundAfter = params.refundAfter;
        agreementHash = params.agreementHash;
        agreementDigest = params.agreementDigest;
        state = State.Created;
        emit TradeInitialized(
            params.tradeId, params.buyer, params.seller, params.arbitrator,
            params.deliveryAttestor, params.totalAmount, params.fundingDeadline,
            params.refundAfter, params.agreementHash, params.agreementDigest
        );
    }

    function _initializeDeliveryReviewers(InitializationParams calldata params) private {
        for (uint256 i; i < params.deliveryReviewers.length; ++i) {
            address reviewer = params.deliveryReviewers[i];
            if (
                reviewer == address(0) || reviewer == params.buyer || reviewer == params.seller ||
                reviewer == params.arbitrator || reviewer == params.deliveryAttestor ||
                isDeliveryReviewer[reviewer]
            ) revert InvalidDeliveryReviewers();
            isDeliveryReviewer[reviewer] = true;
            _deliveryReviewers.push(reviewer);
        }
    }

    function _initializeMilestones(uint128[] calldata milestoneAmounts)
        private returns (uint256 totalMilestones)
    {
        for (uint256 i; i < milestoneAmounts.length; ++i) {
            uint128 amount = milestoneAmounts[i];
            if (amount == 0) revert InvalidInitialization();
            totalMilestones += amount;
            _milestones.push(Milestone({
                amount: amount,
                releaseAt: 0,
                deliveryEvidenceHash: bytes32(0),
                deliveryAttestationDigest: bytes32(0),
                deliveredAt: 0,
                buyerConfirmationHash: bytes32(0),
                status: MilestoneStatus.Pending,
                buyerConfirmed: false
            }));
        }
    }

    function milestoneCount() external view returns (uint256) {
        return _milestones.length;
    }

    function deliveryReviewerCount() external view returns (uint256) {
        return _deliveryReviewers.length;
    }

    function deliveryReviewer(uint256 index) external view returns (address) {
        if (index >= _deliveryReviewers.length) revert InvalidDeliveryReviewers();
        return _deliveryReviewers[index];
    }

    function milestoneReviewerCount(uint256 milestoneId) external view returns (uint256) {
        _getMilestone(milestoneId);
        return _milestoneReviewers[milestoneId].length;
    }

    function milestoneReviewerAt(uint256 milestoneId, uint256 index) external view returns (address) {
        _getMilestone(milestoneId);
        if (index >= _milestoneReviewers[milestoneId].length) revert InvalidDeliveryReview();
        return _milestoneReviewers[milestoneId][index];
    }

    /// @notice Milestone IDs are 1-based for user-facing APIs.
    function milestone(uint256 milestoneId) external view returns (Milestone memory) {
        if (milestoneId == 0 || milestoneId > _milestones.length) {
            revert InvalidMilestone(milestoneId);
        }
        return _milestones[milestoneId - 1];
    }

    function fund() external nonReentrant onlyBuyer {
        if (state != State.Created) revert InvalidState(state);
        if (block.timestamp > fundingDeadline) revert FundingDeadlinePassed(fundingDeadline);
        state = State.Funded;
        uint256 beforeBalance = tomanToken.balanceOf(address(this));
        tomanToken.safeTransferFrom(msg.sender, address(this), totalAmount);
        uint256 afterBalance = tomanToken.balanceOf(address(this));
        uint256 received = afterBalance - beforeBalance;
        if (received != totalAmount) revert IncorrectFundingAmount(totalAmount, received);

        totalFunded = totalAmount;
        remainingBalance = totalAmount;
        _assertSolvent();
        emit TradeFunded(tradeId, buyer, totalAmount);
    }

    /// @notice Either party may cancel while the escrow is unfunded.
    function cancelUnfunded() external onlyParty {
        if (state != State.Created) revert InvalidState(state);
        state = State.Cancelled;
        emit TradeCancelled(tradeId, msg.sender);
    }

    /// @notice Seller submits delivery evidence signed by the independent attestor bound into the trade agreement.
    function requestMilestoneRelease(
        uint256 milestoneId,
        bytes32 evidenceHash,
        uint64 deliveredAt,
        uint64 validUntil,
        bytes calldata attestorSignature,
        address[] calldata reviewers,
        bytes[] calldata reviewerSignatures
    ) external {
        DeliveryReviewRequest memory request = DeliveryReviewRequest({
            milestoneId: milestoneId,
            evidenceHash: evidenceHash,
            deliveredAt: deliveredAt,
            validUntil: validUntil,
            attestorSignature: attestorSignature,
            reviewers: reviewers,
            reviewerSignatures: reviewerSignatures
        });
        _requestMilestoneRelease(request);
    }

    function _requestMilestoneRelease(DeliveryReviewRequest memory request) private {
        if (msg.sender != seller) revert UnauthorizedParty();
        if (state != State.Funded && state != State.InProgress) revert InvalidState(state);
        if (refundPending) revert InvalidState(state);
        if (request.evidenceHash == bytes32(0)) revert InvalidEvidenceHash();
        if (request.deliveredAt > block.timestamp) revert DeliveryAttestationFromFuture(request.deliveredAt);
        if (block.timestamp - request.deliveredAt > MAX_DELIVERY_ATTESTATION_AGE) {
            revert DeliveryAttestationStale(request.deliveredAt);
        }
        if (
            request.validUntil < block.timestamp ||
            uint256(request.validUntil) > block.timestamp + MAX_DELIVERY_SIGNATURE_LIFETIME
        ) revert DeliveryAttestationExpired(request.validUntil);

        Milestone storage item = _getMilestone(request.milestoneId);
        if (item.status != MilestoneStatus.Pending) revert InvalidMilestone(request.milestoneId);

        bytes32 attestationDigest = _deliveryAttestationDigest(
            request.milestoneId, request.evidenceHash, request.deliveredAt, request.validUntil
        );
        if (!SignatureChecker.isValidSignatureNow(
            deliveryAttestor, attestationDigest, request.attestorSignature
        )) revert InvalidDeliveryAttestation();

        bytes32 reviewerSetHash = _validateAndStoreDeliveryReviews(request, attestationDigest);
        item.status = MilestoneStatus.ReleasePending;
        item.releaseAt = _toUint64(block.timestamp + RELEASE_DELAY);
        item.deliveryEvidenceHash = request.evidenceHash;
        item.deliveryAttestationDigest = attestationDigest;
        item.deliveredAt = request.deliveredAt;
        state = State.InProgress;

        emit MilestoneReleaseRequested(
            tradeId, request.milestoneId, seller, item.amount, request.deliveredAt,
            item.releaseAt, request.evidenceHash, attestationDigest
        );
        emit MilestoneReviewerQuorumAccepted(
            tradeId, request.milestoneId, reviewerSetHash, uint8(request.reviewers.length)
        );
    }

    /// @notice EIP-712 digest that each independent reviewer signs for the exact attested milestone.
    function deliveryReviewDigest(
        uint256 milestoneId,
        bytes32 evidenceHash,
        bytes32 attestationDigest,
        address reviewer,
        uint64 deliveredAt,
        uint64 validUntil
    ) external view returns (bytes32) {
        _getMilestone(milestoneId);
        DeliveryReviewData memory data = DeliveryReviewData({
            milestoneId: milestoneId,
            evidenceHash: evidenceHash,
            attestationDigest: attestationDigest,
            deliveredAt: deliveredAt,
            validUntil: validUntil
        });
        return _deliveryReviewDigest(data, reviewer);
    }

    function _validateAndStoreDeliveryReviews(
        DeliveryReviewRequest memory request,
        bytes32 attestationDigest
    ) private returns (bytes32 reviewerSetHash) {
        uint256 reviewerCount = request.reviewers.length;
        if (
            reviewerCount != request.reviewerSignatures.length ||
            reviewerCount < deliveryReviewQuorum ||
            reviewerCount > _deliveryReviewers.length
        ) revert InvalidDeliveryReview();

        DeliveryReviewData memory data = DeliveryReviewData({
            milestoneId: request.milestoneId,
            evidenceHash: request.evidenceHash,
            attestationDigest: attestationDigest,
            deliveredAt: request.deliveredAt,
            validUntil: request.validUntil
        });
        bytes32[] memory reviewerHashes = new bytes32[](reviewerCount);
        for (uint256 i; i < reviewerCount; ++i) {
            address reviewer = request.reviewers[i];
            if (!isDeliveryReviewer[reviewer]) revert InvalidDeliveryReview();
            for (uint256 j; j < i; ++j) {
                if (request.reviewers[j] == reviewer) revert InvalidDeliveryReview();
            }
            bytes32 digest = _deliveryReviewDigest(data, reviewer);
            if (!SignatureChecker.isValidSignatureNow(reviewer, digest, request.reviewerSignatures[i])) {
                revert InvalidDeliveryReview();
            }
            reviewerHashes[i] = bytes32(uint256(uint160(reviewer)));
            _milestoneReviewers[request.milestoneId].push(reviewer);
            emit MilestoneReviewAccepted(tradeId, request.milestoneId, reviewer, digest);
        }
        reviewerSetHash = keccak256(abi.encode(reviewerHashes));
    }

    function _deliveryReviewDigest(
        DeliveryReviewData memory data,
        address reviewer
    ) private view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                DELIVERY_REVIEW_TYPEHASH,
                tradeId,
                data.milestoneId,
                data.evidenceHash,
                data.attestationDigest,
                reviewer,
                data.deliveredAt,
                data.validUntil
            )
        );
        return _hashTypedDataV4(structHash);
    }

    /// @notice EIP-712 digest for a delivery attestor. The signer is the independent attestor in the signed agreement.
    function deliveryAttestationDigest(
        uint256 milestoneId,
        bytes32 evidenceHash,
        uint64 deliveredAt,
        uint64 validUntil
    ) external view returns (bytes32) {
        return _deliveryAttestationDigest(milestoneId, evidenceHash, deliveredAt, validUntil);
    }

    /// @notice Buyer may add an explicit delivery confirmation during the same 24-hour window.
    /// @dev Confirmation does not bypass the agreed challenge delay.
    function confirmMilestoneDelivery(uint256 milestoneId, bytes32 confirmationHash) external onlyBuyer {
        if (state != State.InProgress) revert InvalidState(state);
        if (confirmationHash == bytes32(0)) revert InvalidEvidenceHash();

        Milestone storage item = _getMilestone(milestoneId);
        if (item.status != MilestoneStatus.ReleasePending || item.buyerConfirmed) {
            revert InvalidMilestone(milestoneId);
        }
        item.buyerConfirmed = true;
        item.buyerConfirmationHash = confirmationHash;
        emit MilestoneBuyerConfirmed(tradeId, milestoneId, confirmationHash);
    }

    /// @notice Anyone may finalize after the signed terms' 24-hour challenge window.
    /// @dev If the buyer remains silent, the pre-agreed timeout rule permits release; it is not proof of delivery.
    function finalizeMilestoneRelease(uint256 milestoneId) external {
        if (state != State.InProgress) revert InvalidState(state);
        if (refundPending) revert InvalidState(state);

        Milestone storage item = _getMilestone(milestoneId);
        if (item.status != MilestoneStatus.ReleasePending) revert InvalidMilestone(milestoneId);
        if (block.timestamp < item.releaseAt) revert ReleaseDelayActive(item.releaseAt);

        uint128 amount = item.amount;
        if (remainingBalance < amount) revert InvalidDisputeResolution();

        item.status = MilestoneStatus.Released;
        remainingBalance -= amount;
        totalAllocated += amount;
        _credit(seller, amount);

        if (remainingBalance == 0) state = State.Settled;
        _assertSolvent();
        emit MilestoneReleased(tradeId, milestoneId, amount, seller);
    }

    /// @notice Buyer may start a refund of the unallocated balance after the agreed refundAfter time.
    /// @dev Reaching refundAfter never proves non-delivery or triggers an automatic refund.
    function requestRefund(bytes32 evidenceHash) external onlyBuyer {
        if (state != State.Funded && state != State.InProgress) revert InvalidState(state);
        if (block.timestamp < refundAfter) revert RefundNotAvailable(refundAfter);
        if (remainingBalance == 0 || refundPending) revert NoRefundPending();
        if (evidenceHash == bytes32(0)) revert InvalidEvidenceHash();
        if (_hasPendingRelease()) revert PendingMilestoneRelease();

        refundPending = true;
        refundExecuteAt = _toUint64(block.timestamp + REFUND_DELAY);
        refundEvidenceHash = evidenceHash;
        emit RefundRequested(tradeId, remainingBalance, refundExecuteAt, evidenceHash);
    }

    /// @notice Finalizes a buyer refund only after the 24-hour seller challenge period.
    function finalizeRefund() external {
        if (state != State.Funded && state != State.InProgress) revert InvalidState(state);
        if (!refundPending) revert NoRefundPending();
        if (block.timestamp < refundExecuteAt) revert RefundDelayActive(refundExecuteAt);

        uint128 amount = remainingBalance;
        if (amount == 0) revert NoRefundPending();

        refundPending = false;
        remainingBalance = 0;
        totalAllocated += amount;
        _credit(buyer, amount);
        state = State.Refunded;
        _assertSolvent();
        emit RefundFinalized(tradeId, amount, buyer);
    }

    /// @notice Either party may freeze this trade's settlement path by opening a dispute.
    function raiseDispute(bytes32 evidenceHash) external onlyParty {
        if (state != State.Funded && state != State.InProgress) revert InvalidState(state);
        if (remainingBalance == 0) revert InvalidState(state);
        if (evidenceHash == bytes32(0)) revert InvalidEvidenceHash();

        state = State.Disputed;
        refundPending = false;
        disputeEvidenceHash = evidenceHash;
        emit DisputeOpened(tradeId, msg.sender, evidenceHash);
    }

    /// @notice The named arbitrator proposes the final split of the remaining escrowed value.
    /// @dev The result receives a further 24-hour delay before anyone can execute it.
    function resolveDispute(
        uint128 sellerAward,
        uint128 buyerRefund,
        bytes32 decisionHash
    ) external {
        if (msg.sender != arbitrator) revert UnauthorizedArbitrator();
        if (state != State.Disputed || resolutionPending) revert NoDisputeOpen();
        if (decisionHash == bytes32(0)) revert InvalidEvidenceHash();
        if (uint256(sellerAward) + buyerRefund != remainingBalance) {
            revert InvalidDisputeResolution();
        }

        _setResolution(sellerAward, buyerRefund, decisionHash, false);
    }

    /// @notice Buyer and seller can avoid a stalled arbitrator by signing the same split.
    function submitMutualResolution(
        uint128 sellerAward,
        uint128 buyerRefund,
        bytes32 decisionHash,
        uint64 deadline,
        bytes calldata buyerSignature,
        bytes calldata sellerSignature
    ) external {
        if (state != State.Disputed || resolutionPending) revert NoDisputeOpen();
        if (block.timestamp > deadline) revert MutualResolutionExpired(deadline);
        if (decisionHash == bytes32(0)) revert InvalidEvidenceHash();
        if (uint256(sellerAward) + buyerRefund != remainingBalance) {
            revert InvalidDisputeResolution();
        }

        bytes32 digest = _mutualResolutionDigest(
            sellerAward,
            buyerRefund,
            decisionHash,
            resolutionNonce,
            deadline
        );
        if (
            !SignatureChecker.isValidSignatureNow(buyer, digest, buyerSignature) ||
            !SignatureChecker.isValidSignatureNow(seller, digest, sellerSignature)
        ) revert MutualResolutionSignatureInvalid();

        resolutionNonce += 1;
        _setResolution(sellerAward, buyerRefund, decisionHash, true);
    }

    /// @notice Anyone may execute the arbitration/mutual-consent split after 24 hours.
    function finalizeDisputeResolution() external {
        if (state != State.Disputed || !resolutionPending) revert NoDisputeOpen();
        if (block.timestamp < resolutionExecuteAt) {
            revert ResolutionDelayActive(resolutionExecuteAt);
        }

        uint128 sellerAward = resolutionSellerAward;
        uint128 buyerRefund = resolutionBuyerRefund;
        bytes32 decisionHash = resolutionDecisionHash;
        if (uint256(sellerAward) + buyerRefund != remainingBalance) {
            revert InvalidDisputeResolution();
        }

        resolutionPending = false;
        remainingBalance = 0;
        totalAllocated += uint256(sellerAward) + buyerRefund;
        if (sellerAward != 0) _credit(seller, sellerAward);
        if (buyerRefund != 0) _credit(buyer, buyerRefund);
        state = State.Resolved;
        _assertSolvent();

        emit DisputeResolved(tradeId, sellerAward, buyerRefund, decisionHash);
    }

    /// @notice Pull-based payout to the claimant's own wallet. No third party can redirect a claim.
    function claim() external nonReentrant returns (uint256 amount) {
        amount = claimable[msg.sender];
        if (amount == 0) revert NothingToClaim();

        claimable[msg.sender] = 0;
        totalClaimable -= amount;
        totalClaimed += amount;
        tomanToken.safeTransfer(msg.sender, amount);
        _assertSolvent();
        emit FundsClaimed(tradeId, msg.sender, amount);
    }

    function accountingInvariant()
        external
        view
        returns (uint256 escrowLiabilities, uint256 tokenBalance, bool solvent)
    {
        escrowLiabilities = uint256(remainingBalance) + totalClaimable;
        tokenBalance = tomanToken.balanceOf(address(this));
        solvent = tokenBalance >= escrowLiabilities;
    }

    function mutualResolutionDigest(
        uint128 sellerAward,
        uint128 buyerRefund,
        bytes32 decisionHash,
        uint256 nonce,
        uint64 deadline
    ) external view returns (bytes32) {
        return _mutualResolutionDigest(sellerAward, buyerRefund, decisionHash, nonce, deadline);
    }

    function _setResolution(
        uint128 sellerAward,
        uint128 buyerRefund,
        bytes32 decisionHash,
        bool mutualConsent
    ) private {
        resolutionPending = true;
        resolutionSellerAward = sellerAward;
        resolutionBuyerRefund = buyerRefund;
        resolutionDecisionHash = decisionHash;
        resolutionExecuteAt = _toUint64(block.timestamp + RESOLUTION_DELAY);
        emit DisputeResolutionProposed(
            tradeId,
            msg.sender,
            sellerAward,
            buyerRefund,
            resolutionExecuteAt,
            decisionHash,
            mutualConsent
        );
    }

    function _deliveryAttestationDigest(
        uint256 milestoneId,
        bytes32 evidenceHash,
        uint64 deliveredAt,
        uint64 validUntil
    ) private view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(DELIVERY_ATTESTATION_TYPEHASH, tradeId, milestoneId, evidenceHash, deliveredAt, validUntil)
        );
        return _hashTypedDataV4(structHash);
    }

    function _toUint64(uint256 timestamp) private pure returns (uint64) {
        if (timestamp > type(uint64).max) revert TimestampOverflow();
        return uint64(timestamp);
    }

    function _mutualResolutionDigest(
        uint128 sellerAward,
        uint128 buyerRefund,
        bytes32 decisionHash,
        uint256 nonce,
        uint64 deadline
    ) private view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                MUTUAL_RESOLUTION_TYPEHASH,
                tradeId,
                sellerAward,
                buyerRefund,
                decisionHash,
                nonce,
                deadline
            )
        );
        return _hashTypedDataV4(structHash);
    }

    function _getMilestone(uint256 milestoneId) private view returns (Milestone storage item) {
        if (milestoneId == 0 || milestoneId > _milestones.length) {
            revert InvalidMilestone(milestoneId);
        }
        item = _milestones[milestoneId - 1];
    }

    function _hasPendingRelease() private view returns (bool) {
        for (uint256 i; i < _milestones.length; ++i) {
            if (_milestones[i].status == MilestoneStatus.ReleasePending) return true;
        }
        return false;
    }

    function _credit(address beneficiary, uint256 amount) private {
        if (amount == 0) return;
        claimable[beneficiary] += amount;
        totalClaimable += amount;
    }

    function _assertSolvent() private view {
        uint256 expected = uint256(remainingBalance) + totalClaimable;
        uint256 actual = tomanToken.balanceOf(address(this));
        if (actual < expected) revert AccountingInvariantBroken(expected, actual);
    }
}
