// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ITomanBurnable is IERC20 {
    function burn(uint256 amount) external;
}

interface IReserveConsumption {
    function consumeRedemptionBacking(bytes32 redemptionId, uint256 amount, bytes32 payoutReferenceHash)
        external;
}

/// @title RedemptionController
/// @notice Escrows TOMAN for redemption and atomically burns tokens/reduces backing after operator-confirmed payout.
contract RedemptionController is AccessControl, ReentrancyGuard {
    using SafeERC20 for ITomanBurnable;

    bytes32 public constant REDEMPTION_OPERATOR_ROLE = keccak256("REDEMPTION_OPERATOR_ROLE");

    enum Status {
        None,
        Pending,
        Completed,
        Rejected,
        Cancelled
    }

    struct RedemptionRequest {
        address requester;
        uint256 amount;
        uint64 createdAt;
        Status status;
    }

    ITomanBurnable public immutable token;
    IReserveConsumption public immutable reserves;
    uint256 public nextRequestId = 1;
    mapping(uint256 requestId => RedemptionRequest request) public requests;
    mapping(uint256 requestId => bytes32 payoutReferenceHash) public payoutReferences;
    mapping(bytes32 payoutReferenceHash => bool used) public usedPayoutReferenceHashes;

    error ZeroAddress();
    error ZeroAmount();
    error UnknownRequest(uint256 requestId);
    error RequestNotPending(uint256 requestId);
    error InvalidPayoutReference();
    error DuplicatePayoutReference(bytes32 payoutReferenceHash);
    error NotRequester();

    event RedemptionRequested(
        uint256 indexed requestId,
        address indexed requester,
        uint256 amount
    );
    event RedemptionCompleted(
        uint256 indexed requestId,
        address indexed requester,
        uint256 amount,
        bytes32 payoutReferenceHash,
        address indexed operator
    );
    event RedemptionRejected(
        uint256 indexed requestId,
        address indexed requester,
        uint256 amount,
        address indexed operator
    );
    event RedemptionCancelled(uint256 indexed requestId, address indexed requester, uint256 amount);

    constructor(address admin, address tokenAddress, address reserveRegistry, address initialOperator) {
        if (
            admin == address(0) || tokenAddress == address(0) || reserveRegistry == address(0)
                || initialOperator == address(0)
        ) revert ZeroAddress();

        token = ITomanBurnable(tokenAddress);
        reserves = IReserveConsumption(reserveRegistry);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(REDEMPTION_OPERATOR_ROLE, initialOperator);
    }

    function requestRedemption(uint256 amount) external nonReentrant returns (uint256 requestId) {
        if (amount == 0) revert ZeroAmount();

        requestId = nextRequestId++;
        requests[requestId] = RedemptionRequest({
            requester: msg.sender,
            amount: amount,
            createdAt: uint64(block.timestamp),
            status: Status.Pending
        });

        token.safeTransferFrom(msg.sender, address(this), amount);
        emit RedemptionRequested(requestId, msg.sender, amount);
    }

    /// @dev Call only after the corresponding fiat payout has actually been sent off-chain.
    function completeRedemption(uint256 requestId, bytes32 payoutReferenceHash)
        external
        onlyRole(REDEMPTION_OPERATOR_ROLE)
        nonReentrant
    {
        RedemptionRequest storage request = _pendingRequest(requestId);
        if (payoutReferenceHash == bytes32(0)) revert InvalidPayoutReference();
        if (usedPayoutReferenceHashes[payoutReferenceHash]) {
            revert DuplicatePayoutReference(payoutReferenceHash);
        }

        request.status = Status.Completed;
        payoutReferences[requestId] = payoutReferenceHash;
        usedPayoutReferenceHashes[payoutReferenceHash] = true;

        // Both calls revert together: no burn can occur without the matching backing reduction.
        token.burn(request.amount);
        reserves.consumeRedemptionBacking(
            keccak256(abi.encode(address(this), requestId)),
            request.amount,
            payoutReferenceHash
        );

        emit RedemptionCompleted(
            requestId,
            request.requester,
            request.amount,
            payoutReferenceHash,
            msg.sender
        );
    }

    function rejectRedemption(uint256 requestId)
        external
        onlyRole(REDEMPTION_OPERATOR_ROLE)
        nonReentrant
    {
        RedemptionRequest storage request = _pendingRequest(requestId);
        request.status = Status.Rejected;
        token.safeTransfer(request.requester, request.amount);

        emit RedemptionRejected(requestId, request.requester, request.amount, msg.sender);
    }

    function cancelRedemption(uint256 requestId) external nonReentrant {
        RedemptionRequest storage request = _pendingRequest(requestId);
        if (request.requester != msg.sender) revert NotRequester();

        request.status = Status.Cancelled;
        token.safeTransfer(request.requester, request.amount);
        emit RedemptionCancelled(requestId, request.requester, request.amount);
    }

    function _pendingRequest(uint256 requestId) internal view returns (RedemptionRequest storage request) {
        request = requests[requestId];
        if (request.status == Status.None) revert UnknownRequest(requestId);
        if (request.status != Status.Pending) revert RequestNotPending(requestId);
    }
}
