// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title OracleRegistry
/// @notice Registry and per-claim quorum policy for independent oracle signers.
/// @dev Stores signer authorization only; never stores provider credentials or personal data.
contract OracleRegistry is AccessControl {
    bytes32 public constant ORACLE_ADMIN_ROLE = keccak256("ORACLE_ADMIN_ROLE");
    uint8 public constant MAX_THRESHOLD = 16;

    struct OracleStatus {
        bool active;
        uint64 validUntil; // zero means no scheduled expiry
    }

    mapping(bytes32 claimType => mapping(address signer => OracleStatus)) private _oracles;
    mapping(bytes32 claimType => uint8 threshold) public quorumThreshold;

    error ZeroAddress();
    error InvalidClaimType();
    error InvalidThreshold(uint8 threshold);
    error OracleNotAuthorized(address signer, bytes32 claimType);
    error SignersNotStrictlyAscending();
    error InsufficientQuorum(uint256 supplied, uint256 required);

    event OracleAuthorizationChanged(
        address indexed signer,
        bytes32 indexed claimType,
        bool active,
        uint64 validUntil
    );
    event QuorumThresholdChanged(bytes32 indexed claimType, uint8 threshold);

    constructor(address admin, address oracleAdmin) {
        if (admin == address(0) || oracleAdmin == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ORACLE_ADMIN_ROLE, oracleAdmin);
    }

    /// @notice Authorize or deactivate a signer for one specific claim family.
    function setOracle(
        address signer,
        bytes32 claimType,
        bool active,
        uint64 validUntil
    ) external onlyRole(ORACLE_ADMIN_ROLE) {
        if (signer == address(0)) revert ZeroAddress();
        if (claimType == bytes32(0)) revert InvalidClaimType();
        if (active && validUntil != 0 && validUntil <= block.timestamp) {
            revert OracleNotAuthorized(signer, claimType);
        }

        _oracles[claimType][signer] = OracleStatus({active: active, validUntil: validUntil});
        emit OracleAuthorizationChanged(signer, claimType, active, validUntil);
    }

    /// @notice Configure the minimum number of distinct authorized signers for a claim.
    function setQuorumThreshold(bytes32 claimType, uint8 threshold)
        external
        onlyRole(ORACLE_ADMIN_ROLE)
    {
        if (claimType == bytes32(0)) revert InvalidClaimType();
        if (threshold == 0 || threshold > MAX_THRESHOLD) {
            revert InvalidThreshold(threshold);
        }

        quorumThreshold[claimType] = threshold;
        emit QuorumThresholdChanged(claimType, threshold);
    }

    function isAuthorized(address signer, bytes32 claimType) public view returns (bool) {
        OracleStatus memory status = _oracles[claimType][signer];
        return status.active && (status.validUntil == 0 || block.timestamp <= status.validUntil);
    }

    function oracleStatus(address signer, bytes32 claimType)
        external
        view
        returns (bool active, uint64 validUntil)
    {
        OracleStatus memory status = _oracles[claimType][signer];
        return (status.active, status.validUntil);
    }

    /// @notice Check a sorted list of distinct signers against the claim-specific threshold.
    /// @dev Sorting makes duplicate signer submissions impossible without an O(n^2) scan.
    function verifyQuorum(bytes32 claimType, address[] calldata signers)
        external
        view
        returns (bool)
    {
        uint8 required = quorumThreshold[claimType];
        if (required == 0) revert InvalidThreshold(required);
        if (signers.length < required) revert InsufficientQuorum(signers.length, required);

        address previous;
        for (uint256 i; i < signers.length; ++i) {
            address signer = signers[i];
            if (signer <= previous) revert SignersNotStrictlyAscending();
            if (!isAuthorized(signer, claimType)) {
                revert OracleNotAuthorized(signer, claimType);
            }
            previous = signer;
        }
        return true;
    }
}
