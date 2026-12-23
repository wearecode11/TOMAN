// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ITomanBurnable is IERC20 {
    function burn(uint256 amount) external;
}

interface IReserveRedemption {
    function quoteRedemptionPayout(bytes32 assetId, uint256 tomanAmount)
        external
        view
        returns (uint256 payoutAmount, uint256 irrPerAssetWad, uint64 observedAt);
    function reserveRedemptionBacking(bytes32 redemptionId, bytes32 assetId, uint256 amount) external;
    function releaseRedemptionBacking(bytes32 redemptionId) external;
    function consumeRedemptionBacking(
        bytes32 redemptionId,
        bytes32 assetId,
        uint256 amount,
        bytes32 payoutReferenceHash
    ) external;
}

/// @title RedemptionController
/// @notice Request-bound redemption with quote locking, threshold processing approval and payout attestations.
/// @dev Real-world payment still occurs off-chain. Signers attest that the exact payout was made; this contract
///      enforces signatures, request details, asset quantity reservation, replay protection, and atomic settlement.
contract RedemptionController is AccessControl, EIP712, ReentrancyGuard {
    using SafeERC20 for ITomanBurnable;

    uint8 public constant MAX_SETTLEMENT_SIGNERS = 16;
    uint64 public constant MIN_REQUEST_LIFETIME = 5 minutes;
    uint64 public constant MAX_REQUEST_LIFETIME = 7 days;
    uint64 public constant MAX_REJECTION_ATTESTATION_LIFETIME = 1 hours;

    bytes32 public constant PROCESSING_APPROVAL_TYPEHASH = keccak256(
        "ProcessingApproval(uint256 requestId,uint256 tomanAmount,bytes32 assetId,uint256 payoutAmount,uint256 quotePriceWad,uint64 quoteObservedAt,bytes32 beneficiaryCommitment,uint64 nonce,uint64 validUntil)"
    );
    bytes32 public constant PAYOUT_ATTESTATION_TYPEHASH = keccak256(
        "PayoutAttestation(uint256 requestId,uint256 tomanAmount,bytes32 assetId,uint256 payoutAmount,uint256 quotePriceWad,uint64 quoteObservedAt,bytes32 beneficiaryCommitment,bytes32 payoutReferenceHash,uint64 payoutCompletedAt,uint64 nonce,uint64 validUntil)"
    );
    bytes32 public constant REJECTION_ATTESTATION_TYPEHASH = keccak256(
        "RejectionAttestation(uint256 requestId,uint256 tomanAmount,bytes32 assetId,uint256 payoutAmount,uint256 quotePriceWad,uint64 quoteObservedAt,bytes32 beneficiaryCommitment,bytes32 reasonHash,uint64 nonce,uint64 validUntil)"
    );

    enum Status {
        None,
        Pending,
        Processing,
        Disputed,
        Completed,
        Rejected,
        Cancelled,
        Expired
    }

    struct RedemptionRequest {
        address requester;
        uint256 tomanAmount;
        bytes32 assetId;
        uint256 payoutAmount;
        uint256 quotePriceWad;
        uint64 quoteObservedAt;
        bytes32 beneficiaryCommitment;
        uint64 createdAt;
        uint64 expiresAt;
        Status status;
    }

    ITomanBurnable public immutable token;
    IReserveRedemption public immutable reserves;

    uint256 public nextRequestId = 1;
    mapping(uint256 requestId => RedemptionRequest request) public requests;
    mapping(uint256 requestId => uint64 nonce) public nextAttestationNonce;
    mapping(uint256 requestId => bytes32 payoutReferenceHash) public payoutReferences;
    mapping(bytes32 payoutReferenceHash => bool used) public usedPayoutReferenceHashes;
    mapping(address signer => bool enabled) public settlementSigners;
    uint8 public settlementSignerCount;
    uint8 public settlementThreshold;

    error ZeroAddress();
    error NotRequester();
    error ZeroAmount();
    error InvalidRequest();
    error InvalidAsset();
    error InvalidBeneficiaryCommitment();
    error InvalidExpiry();
    error UnknownRequest(uint256 requestId);
    error RequestNotPending(uint256 requestId);
    error RequestNotProcessing(uint256 requestId);
    error RequestNotCancellable(uint256 requestId);
    error RequestNotExpired(uint256 requestId);
    error RequestAlreadyTerminal(uint256 requestId);
    error RequestExpired(uint256 requestId);
    error ProcessingRequiresThresholdResolution(uint256 requestId);
    error AttestationExpired(uint64 validUntil);
    error AttestationOutlivesRequest(uint64 validUntil, uint64 requestExpiry);
    error AttestationValidityTooLong(uint64 validUntil, uint64 maximum);
    error InvalidPayoutTimestamp(uint64 payoutCompletedAt);
    error InvalidAttestationNonce(uint64 supplied, uint64 expected);
    error InvalidPayoutReference();
    error DuplicatePayoutReference(bytes32 payoutReferenceHash);
    error InvalidReasonHash();
    error InsufficientSignatures(uint256 supplied, uint256 required);
    error TooManySignatures(uint256 supplied);
    error SignersNotStrictlyAscending();
    error UnauthorizedSettlementSigner(address signer);
    error InvalidSettlementSigner(address signer);
    error InvalidSettlementThreshold(uint8 supplied, uint8 signerCount);
    error SettlementSignerAlreadyConfigured(address signer, bool enabled);

    event SettlementSignerChanged(address indexed signer, bool enabled, uint8 signerCount);
    event SettlementThresholdChanged(uint8 previousThreshold, uint8 newThreshold);
    event RedemptionRequested(
        uint256 indexed requestId,
        address indexed requester,
        uint256 tomanAmount,
        bytes32 indexed assetId,
        uint256 payoutAmount,
        uint256 quotePriceWad,
        uint64 quoteObservedAt,
        bytes32 beneficiaryCommitment,
        uint64 expiresAt
    );
    event RedemptionProcessingStarted(
        uint256 indexed requestId,
        uint64 nonce,
        address indexed submitter,
        uint8 signatures
    );
    event RedemptionCompleted(
        uint256 indexed requestId,
        address indexed requester,
        uint256 tomanAmount,
        bytes32 indexed assetId,
        uint256 payoutAmount,
        bytes32 payoutReferenceHash,
        uint64 nonce,
        address submitter
    );
    event RedemptionRejected(
        uint256 indexed requestId,
        address indexed requester,
        bytes32 reasonHash,
        uint64 nonce,
        address submitter
    );
    event RedemptionDisputed(
        uint256 indexed requestId,
        address indexed requester,
        bytes32 reasonHash
    );
    event RedemptionCancelled(uint256 indexed requestId, address indexed requester, uint256 tomanAmount);
    event RedemptionExpired(uint256 indexed requestId, address indexed requester, uint256 tomanAmount);

    constructor(
        address admin,
        address tokenAddress,
        address reserveRegistry,
        address[] memory initialSettlementSigners,
        uint8 initialThreshold
    ) EIP712("TOMAN Redemption Controller", "1") {
        if (admin == address(0) || tokenAddress == address(0) || reserveRegistry == address(0)) {
            revert ZeroAddress();
        }
        if (
            initialSettlementSigners.length < 2 ||
            initialSettlementSigners.length > MAX_SETTLEMENT_SIGNERS ||
            initialThreshold < 2 ||
            initialThreshold > initialSettlementSigners.length
        ) revert InvalidSettlementThreshold(initialThreshold, uint8(initialSettlementSigners.length));

        token = ITomanBurnable(tokenAddress);
        reserves = IReserveRedemption(reserveRegistry);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);

        for (uint256 i; i < initialSettlementSigners.length; ++i) {
            address signer = initialSettlementSigners[i];
            if (signer == address(0)) revert ZeroAddress();
            if (signer == admin || signer.code.length != 0) revert InvalidSettlementSigner(signer);
            if (settlementSigners[signer]) revert SettlementSignerAlreadyConfigured(signer, true);
            settlementSigners[signer] = true;
            ++settlementSignerCount;
            emit SettlementSignerChanged(signer, true, settlementSignerCount);
        }
        settlementThreshold = initialThreshold;
        emit SettlementThresholdChanged(0, initialThreshold);
    }

    /// @notice Configure the signer set. On mainnet this admin must be the dual-chamber Timelock.
    function setSettlementSigner(address signer, bool enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (signer == address(0)) revert ZeroAddress();
        if (signer.code.length != 0) revert InvalidSettlementSigner(signer);
        if (settlementSigners[signer] == enabled) {
            revert SettlementSignerAlreadyConfigured(signer, enabled);
        }

        if (enabled) {
            if (settlementSignerCount >= MAX_SETTLEMENT_SIGNERS) {
                revert TooManySignatures(settlementSignerCount + 1);
            }
            settlementSigners[signer] = true;
            ++settlementSignerCount;
        } else {
            if (settlementSignerCount - 1 < settlementThreshold) {
                revert InvalidSettlementThreshold(settlementThreshold, settlementSignerCount - 1);
            }
            settlementSigners[signer] = false;
            --settlementSignerCount;
        }
        emit SettlementSignerChanged(signer, enabled, settlementSignerCount);
    }

    function setSettlementThreshold(uint8 newThreshold) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newThreshold < 2 || newThreshold > settlementSignerCount) {
            revert InvalidSettlementThreshold(newThreshold, settlementSignerCount);
        }
        uint8 previous = settlementThreshold;
        settlementThreshold = newThreshold;
        emit SettlementThresholdChanged(previous, newThreshold);
    }

    /// @notice Create a request and lock the exact reserve asset quantity calculated from a fresh price quote.
    /// @param minPayoutAmount Minimum acceptable payout in the selected asset's native smallest units.
    /// @param expiresAt Request expiry. The holder may cancel until processing is threshold-approved.
    function requestRedemption(
        uint256 tomanAmount,
        bytes32 assetId,
        bytes32 beneficiaryCommitment,
        uint256 minPayoutAmount,
        uint64 expiresAt
    ) external nonReentrant returns (uint256 requestId) {
        if (tomanAmount == 0 || minPayoutAmount == 0) revert ZeroAmount();
        if (assetId == bytes32(0)) revert InvalidAsset();
        if (beneficiaryCommitment == bytes32(0)) revert InvalidBeneficiaryCommitment();
        if (
            expiresAt < block.timestamp + MIN_REQUEST_LIFETIME ||
            expiresAt > block.timestamp + MAX_REQUEST_LIFETIME
        ) revert InvalidExpiry();

        (uint256 payoutAmount, uint256 quotePriceWad, uint64 quoteObservedAt) =
            reserves.quoteRedemptionPayout(assetId, tomanAmount);
        if (payoutAmount < minPayoutAmount) revert InvalidRequest();

        requestId = nextRequestId++;
        bytes32 redemptionId = _redemptionId(requestId);

        requests[requestId] = RedemptionRequest({
            requester: msg.sender,
            tomanAmount: tomanAmount,
            assetId: assetId,
            payoutAmount: payoutAmount,
            quotePriceWad: quotePriceWad,
            quoteObservedAt: quoteObservedAt,
            beneficiaryCommitment: beneficiaryCommitment,
            createdAt: uint64(block.timestamp),
            expiresAt: expiresAt,
            status: Status.Pending
        });
        nextAttestationNonce[requestId] = 1;

        token.safeTransferFrom(msg.sender, address(this), tomanAmount);
        reserves.reserveRedemptionBacking(redemptionId, assetId, payoutAmount);

        emit RedemptionRequested(
            requestId,
            msg.sender,
            tomanAmount,
            assetId,
            payoutAmount,
            quotePriceWad,
            quoteObservedAt,
            beneficiaryCommitment,
            expiresAt
        );
    }

    /// @notice Threshold approval locks the user's escrow until payout, rejection or expiry.
    /// @dev The payment provider must not send funds until this transaction is finalized on-chain.
    function startProcessing(
        uint256 requestId,
        uint64 validUntil,
        uint64 nonce,
        bytes[] calldata signatures
    ) external nonReentrant {
        RedemptionRequest storage request = _request(requestId);
        if (request.status != Status.Pending) revert RequestNotPending(requestId);
        _checkAttestationWindow(requestId, request, validUntil);
        _checkNonce(requestId, nonce);

        bytes32 digest = processingApprovalDigest(requestId, validUntil, nonce);
        _verifyThreshold(digest, signatures);

        request.status = Status.Processing;
        nextAttestationNonce[requestId] = nonce + 1;
        emit RedemptionProcessingStarted(requestId, nonce, msg.sender, uint8(signatures.length));
    }

    /// @notice Complete only after the actual external payout, with a threshold-signed proof.
    /// @dev TOMAN burn and exact asset-balance reduction are atomic; any failure reverts both.
    function completeRedemption(
        uint256 requestId,
        bytes32 payoutReferenceHash,
        uint64 payoutCompletedAt,
        uint64 validUntil,
        uint64 nonce,
        bytes[] calldata signatures
    ) external nonReentrant {
        RedemptionRequest storage request = _request(requestId);
        if (request.status != Status.Processing && request.status != Status.Disputed) {
            revert RequestNotProcessing(requestId);
        }
        if (payoutReferenceHash == bytes32(0)) revert InvalidPayoutReference();
        if (usedPayoutReferenceHashes[payoutReferenceHash]) {
            revert DuplicatePayoutReference(payoutReferenceHash);
        }
        _checkPayoutAttestationWindow(request, payoutCompletedAt, validUntil);
        _checkNonce(requestId, nonce);

        bytes32 digest = payoutAttestationDigest(
            requestId,
            payoutReferenceHash,
            payoutCompletedAt,
            validUntil,
            nonce
        );
        _verifyThreshold(digest, signatures);

        request.status = Status.Completed;
        payoutReferences[requestId] = payoutReferenceHash;
        usedPayoutReferenceHashes[payoutReferenceHash] = true;
        nextAttestationNonce[requestId] = nonce + 1;

        token.burn(request.tomanAmount);
        reserves.consumeRedemptionBacking(
            _redemptionId(requestId),
            request.assetId,
            request.payoutAmount,
            payoutReferenceHash
        );

        emit RedemptionCompleted(
            requestId,
            request.requester,
            request.tomanAmount,
            request.assetId,
            request.payoutAmount,
            payoutReferenceHash,
            nonce,
            msg.sender
        );
    }

    /// @notice A threshold-signed rejection returns the TOMAN escrow and releases the reserve lock.
    function rejectRedemption(
        uint256 requestId,
        bytes32 reasonHash,
        uint64 validUntil,
        uint64 nonce,
        bytes[] calldata signatures
    ) external nonReentrant {
        RedemptionRequest storage request = _request(requestId);
        if (
            request.status != Status.Pending &&
            request.status != Status.Processing &&
            request.status != Status.Disputed
        ) revert RequestAlreadyTerminal(requestId);
        if (reasonHash == bytes32(0)) revert InvalidReasonHash();
        _checkRejectionAttestationWindow(validUntil);
        _checkNonce(requestId, nonce);

        bytes32 digest = rejectionAttestationDigest(requestId, reasonHash, validUntil, nonce);
        _verifyThreshold(digest, signatures);

        request.status = Status.Rejected;
        nextAttestationNonce[requestId] = nonce + 1;
        reserves.releaseRedemptionBacking(_redemptionId(requestId));
        token.safeTransfer(request.requester, request.tomanAmount);

        emit RedemptionRejected(requestId, request.requester, reasonHash, nonce, msg.sender);
    }

    /// @notice Mark a processing request as disputed without exposing personal/payment data on-chain.
    /// @dev The settlement lock remains held; quorum payout or rejection attestations must resolve it.
    function openDispute(uint256 requestId, bytes32 reasonHash) external nonReentrant {
        RedemptionRequest storage request = _request(requestId);
        if (request.requester != msg.sender) revert NotRequester();
        if (request.status != Status.Processing) revert RequestNotProcessing(requestId);
        if (reasonHash == bytes32(0)) revert InvalidReasonHash();

        request.status = Status.Disputed;
        emit RedemptionDisputed(requestId, request.requester, reasonHash);
    }

    /// @notice The requester can cancel only before threshold-approved processing starts.
    function cancelRedemption(uint256 requestId) external nonReentrant {
        RedemptionRequest storage request = _request(requestId);
        if (request.requester != msg.sender) revert NotRequester();
        if (request.status != Status.Pending) revert RequestNotCancellable(requestId);

        request.status = Status.Cancelled;
        reserves.releaseRedemptionBacking(_redemptionId(requestId));
        token.safeTransfer(request.requester, request.tomanAmount);
        emit RedemptionCancelled(requestId, request.requester, request.tomanAmount);
    }

    /// @notice Refund an uncompleted request after its fixed processing deadline.
    /// @dev The payment service must never pay after expiresAt; an expired request cannot be completed.
    function expireRedemption(uint256 requestId) external nonReentrant {
        RedemptionRequest storage request = _request(requestId);
        if (request.status == Status.Processing || request.status == Status.Disputed) {
            // Once settlement has been approved to proceed, a payout may already have left
            // the bank/payment rail. Do not auto-refund solely because its on-chain proof is late.
            revert ProcessingRequiresThresholdResolution(requestId);
        }
        if (request.status != Status.Pending) revert RequestAlreadyTerminal(requestId);
        if (block.timestamp <= request.expiresAt) revert RequestNotExpired(requestId);

        request.status = Status.Expired;
        reserves.releaseRedemptionBacking(_redemptionId(requestId));
        token.safeTransfer(request.requester, request.tomanAmount);
        emit RedemptionExpired(requestId, request.requester, request.tomanAmount);
    }

    /// @notice EIP-712 digest to be signed by the configured settlement signer quorum.
    function processingApprovalDigest(uint256 requestId, uint64 validUntil, uint64 nonce)
        public
        view
        returns (bytes32)
    {
        RedemptionRequest memory request = _requestView(requestId);
        return _hashTypedDataV4(keccak256(abi.encode(
            PROCESSING_APPROVAL_TYPEHASH,
            requestId,
            request.tomanAmount,
            request.assetId,
            request.payoutAmount,
            request.quotePriceWad,
            request.quoteObservedAt,
            request.beneficiaryCommitment,
            nonce,
            validUntil
        )));
    }

    /// @notice EIP-712 digest to be signed only after the exact payout has actually been sent.
    function payoutAttestationDigest(
        uint256 requestId,
        bytes32 payoutReferenceHash,
        uint64 payoutCompletedAt,
        uint64 validUntil,
        uint64 nonce
    ) public view returns (bytes32) {
        RedemptionRequest memory request = _requestView(requestId);
        return _hashTypedDataV4(keccak256(abi.encode(
            PAYOUT_ATTESTATION_TYPEHASH,
            requestId,
            request.tomanAmount,
            request.assetId,
            request.payoutAmount,
            request.quotePriceWad,
            request.quoteObservedAt,
            request.beneficiaryCommitment,
            payoutReferenceHash,
            payoutCompletedAt,
            nonce,
            validUntil
        )));
    }

    /// @notice EIP-712 digest for a threshold-signed rejection.
    function rejectionAttestationDigest(
        uint256 requestId,
        bytes32 reasonHash,
        uint64 validUntil,
        uint64 nonce
    ) public view returns (bytes32) {
        RedemptionRequest memory request = _requestView(requestId);
        return _hashTypedDataV4(keccak256(abi.encode(
            REJECTION_ATTESTATION_TYPEHASH,
            requestId,
            request.tomanAmount,
            request.assetId,
            request.payoutAmount,
            request.quotePriceWad,
            request.quoteObservedAt,
            request.beneficiaryCommitment,
            reasonHash,
            nonce,
            validUntil
        )));
    }

    function _request(uint256 requestId) internal view returns (RedemptionRequest storage request) {
        request = requests[requestId];
        if (request.status == Status.None) revert UnknownRequest(requestId);
    }

    function _requestView(uint256 requestId) internal view returns (RedemptionRequest memory request) {
        request = requests[requestId];
        if (request.status == Status.None) revert UnknownRequest(requestId);
    }

    function _checkAttestationWindow(
        uint256 requestId,
        RedemptionRequest storage request,
        uint64 validUntil
    ) internal view {
        if (block.timestamp > request.expiresAt) revert RequestExpired(requestId);
        if (validUntil < block.timestamp) revert AttestationExpired(validUntil);
        if (validUntil > request.expiresAt) {
            revert AttestationOutlivesRequest(validUntil, request.expiresAt);
        }
    }

    function _checkRejectionAttestationWindow(uint64 validUntil) internal view {
        if (validUntil < block.timestamp) revert AttestationExpired(validUntil);
        uint64 maximum = uint64(block.timestamp + MAX_REJECTION_ATTESTATION_LIFETIME);
        if (validUntil > maximum) revert AttestationValidityTooLong(validUntil, maximum);
    }

    function _checkPayoutAttestationWindow(
        RedemptionRequest storage request,
        uint64 payoutCompletedAt,
        uint64 validUntil
    ) internal view {
        if (
            payoutCompletedAt < request.createdAt ||
            payoutCompletedAt > request.expiresAt ||
            payoutCompletedAt > block.timestamp
        ) revert InvalidPayoutTimestamp(payoutCompletedAt);

        if (validUntil < block.timestamp) revert AttestationExpired(validUntil);
        uint64 maximum = uint64(block.timestamp + MAX_REJECTION_ATTESTATION_LIFETIME);
        if (validUntil > maximum) revert AttestationValidityTooLong(validUntil, maximum);
    }

    function _checkNonce(uint256 requestId, uint64 supplied) internal view {
        uint64 expected = nextAttestationNonce[requestId];
        if (supplied != expected) revert InvalidAttestationNonce(supplied, expected);
    }

    function _verifyThreshold(bytes32 digest, bytes[] calldata signatures) internal view {
        uint256 required = settlementThreshold;
        if (signatures.length < required) {
            revert InsufficientSignatures(signatures.length, required);
        }
        if (signatures.length > settlementSignerCount || signatures.length > MAX_SETTLEMENT_SIGNERS) {
            revert TooManySignatures(signatures.length);
        }

        address previousSigner;
        for (uint256 i; i < signatures.length; ++i) {
            address signer = ECDSA.recover(digest, signatures[i]);
            if (signer <= previousSigner) revert SignersNotStrictlyAscending();
            if (!settlementSigners[signer]) revert InvalidSettlementSigner(signer);
            previousSigner = signer;
        }
    }

    function _redemptionId(uint256 requestId) internal view returns (bytes32) {
        return keccak256(abi.encode(address(this), requestId));
    }
}
