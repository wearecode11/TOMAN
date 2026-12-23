// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

interface ITomanSupply {
    function totalSupply() external view returns (uint256);
}

/// @title ReserveRegistry
/// @notice Records reserve attestations supplied by authorized off-chain attestors.
/// @dev A report hash is an auditable reference, NOT an on-chain proof of a bank deposit.
contract ReserveRegistry is AccessControl {
    bytes32 public constant ATTESTOR_ROLE = keccak256("ATTESTOR_ROLE");
    bytes32 public constant REDEMPTION_CONTROLLER_ROLE = keccak256("REDEMPTION_CONTROLLER_ROLE");

    struct ReserveReport {
        address attestor;
        uint64 timestamp;
        bool increase;
        uint256 amount;
        bytes32 evidenceHash;
    }

    ITomanSupply public immutable token;
    uint256 public verifiedBacking;
    mapping(bytes32 reportId => ReserveReport report) public reports;

    error ZeroAddress();
    error ZeroAmount();
    error InvalidReport();
    error DuplicateReport(bytes32 reportId);
    error InsufficientBackingAfterReduction(uint256 proposedBacking, uint256 outstandingSupply);

    event BackingIncreased(
        bytes32 indexed reportId,
        uint256 amount,
        uint256 newVerifiedBacking,
        bytes32 evidenceHash,
        address indexed attestor
    );
    event BackingDecreased(
        bytes32 indexed reportId,
        uint256 amount,
        uint256 newVerifiedBacking,
        bytes32 evidenceHash,
        address indexed attestor
    );

    constructor(address admin, address tokenAddress, address initialAttestor) {
        if (admin == address(0) || tokenAddress == address(0) || initialAttestor == address(0)) {
            revert ZeroAddress();
        }

        token = ITomanSupply(tokenAddress);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ATTESTOR_ROLE, initialAttestor);
    }

    function recordBackingIncrease(bytes32 reportId, uint256 amount, bytes32 evidenceHash)
        external
        onlyRole(ATTESTOR_ROLE)
    {
        _validateNewReport(reportId, amount, evidenceHash);

        reports[reportId] = ReserveReport({
            attestor: msg.sender,
            timestamp: uint64(block.timestamp),
            increase: true,
            amount: amount,
            evidenceHash: evidenceHash
        });

        verifiedBacking += amount;
        emit BackingIncreased(reportId, amount, verifiedBacking, evidenceHash, msg.sender);
    }

    /// @notice Attestor-recorded downward reserve adjustment unrelated to a token redemption.
    function recordBackingDecrease(bytes32 reportId, uint256 amount, bytes32 evidenceHash)
        external
        onlyRole(ATTESTOR_ROLE)
    {
        _recordBackingDecrease(reportId, amount, evidenceHash);
    }

    /// @notice Atomically accounts for reserve leaving custody after a completed token redemption.
    /// @dev RedemptionController calls this after burning escrowed TOMAN in the same transaction.
    function consumeRedemptionBacking(bytes32 redemptionId, uint256 amount, bytes32 payoutReferenceHash)
        external
        onlyRole(REDEMPTION_CONTROLLER_ROLE)
    {
        _recordBackingDecrease(redemptionId, amount, payoutReferenceHash);
    }

    /// @notice Additional reserve capacity available for new issuance, in TOMAN base units.
    function availableBacking() public view returns (uint256) {
        uint256 supply = token.totalSupply();
        if (supply >= verifiedBacking) return 0;
        return verifiedBacking - supply;
    }

    function isFullyBacked() external view returns (bool) {
        return verifiedBacking >= token.totalSupply();
    }

    function _recordBackingDecrease(bytes32 reportId, uint256 amount, bytes32 evidenceHash) internal {
        _validateNewReport(reportId, amount, evidenceHash);

        if (amount > verifiedBacking) {
            revert InsufficientBackingAfterReduction(0, token.totalSupply());
        }

        uint256 proposedBacking = verifiedBacking - amount;
        uint256 outstandingSupply = token.totalSupply();
        if (proposedBacking < outstandingSupply) {
            revert InsufficientBackingAfterReduction(proposedBacking, outstandingSupply);
        }

        reports[reportId] = ReserveReport({
            attestor: msg.sender,
            timestamp: uint64(block.timestamp),
            increase: false,
            amount: amount,
            evidenceHash: evidenceHash
        });

        verifiedBacking = proposedBacking;
        emit BackingDecreased(reportId, amount, verifiedBacking, evidenceHash, msg.sender);
    }

    function _validateNewReport(bytes32 reportId, uint256 amount, bytes32 evidenceHash) internal view {
        if (reportId == bytes32(0) || evidenceHash == bytes32(0)) revert InvalidReport();
        if (amount == 0) revert ZeroAmount();
        if (reports[reportId].attestor != address(0)) revert DuplicateReport(reportId);
    }
}
