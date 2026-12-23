// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

interface ICoalitionIdentityRegistry {
    function isVerified(address wallet) external view returns (bool);
}

/// @title CoalitionManager
/// @notice Creates opt-in groups for organizing verified TOMAN members.
/// @dev Joining a coalition does NOT transfer votes. Each member must separately delegate
///      their HolderAssembly vote to the representative; coalition membership never mints votes.
contract CoalitionManager {
    struct Coalition {
        bytes32 nameHash;
        address founder;
        address representative;
        uint64 createdAt;
        uint64 memberCount;
        bool active;
    }

    ICoalitionIdentityRegistry public immutable identityRegistry;
    uint256 public coalitionNonce;

    mapping(bytes32 coalitionId => Coalition coalition) public coalitions;
    mapping(bytes32 coalitionId => mapping(address member => bool active)) public members;

    error NotVerifiedMember(address member);
    error CoalitionNotFound(bytes32 coalitionId);
    error CoalitionInactive(bytes32 coalitionId);
    error AlreadyCoalitionMember(address member);
    error NotCoalitionMember(address member);
    error NotFounder();
    error ZeroValue();

    event CoalitionCreated(
        bytes32 indexed coalitionId,
        bytes32 indexed nameHash,
        address indexed founder,
        address representative
    );
    event CoalitionJoined(bytes32 indexed coalitionId, address indexed member);
    event CoalitionLeft(bytes32 indexed coalitionId, address indexed member);
    event CoalitionRepresentativeChanged(
        bytes32 indexed coalitionId,
        address indexed oldRepresentative,
        address indexed newRepresentative
    );
    event CoalitionClosed(bytes32 indexed coalitionId);

    constructor(address registry) {
        if (registry == address(0)) revert ZeroValue();
        identityRegistry = ICoalitionIdentityRegistry(registry);
    }

    function createCoalition(bytes32 nameHash, address representative)
        external
        returns (bytes32 coalitionId)
    {
        _requireVerified(msg.sender);
        _requireVerified(representative);
        if (nameHash == bytes32(0) || representative == address(0)) revert ZeroValue();

        coalitionId = keccak256(
            abi.encode(block.chainid, address(this), msg.sender, nameHash, ++coalitionNonce)
        );

        coalitions[coalitionId] = Coalition({
            nameHash: nameHash,
            founder: msg.sender,
            representative: representative,
            createdAt: uint64(block.timestamp),
            memberCount: 1,
            active: true
        });
        members[coalitionId][msg.sender] = true;

        emit CoalitionCreated(coalitionId, nameHash, msg.sender, representative);
        emit CoalitionJoined(coalitionId, msg.sender);
    }

    function joinCoalition(bytes32 coalitionId) external {
        _requireVerified(msg.sender);
        Coalition storage coalition = _activeCoalition(coalitionId);
        if (members[coalitionId][msg.sender]) revert AlreadyCoalitionMember(msg.sender);

        members[coalitionId][msg.sender] = true;
        coalition.memberCount += 1;
        emit CoalitionJoined(coalitionId, msg.sender);
    }

    function leaveCoalition(bytes32 coalitionId) external {
        Coalition storage coalition = _existingCoalition(coalitionId);
        if (!members[coalitionId][msg.sender]) revert NotCoalitionMember(msg.sender);

        members[coalitionId][msg.sender] = false;
        coalition.memberCount -= 1;
        emit CoalitionLeft(coalitionId, msg.sender);
    }

    function changeRepresentative(bytes32 coalitionId, address newRepresentative) external {
        Coalition storage coalition = _activeCoalition(coalitionId);
        if (msg.sender != coalition.founder) revert NotFounder();
        if (newRepresentative == address(0)) revert ZeroValue();
        _requireVerified(newRepresentative);

        address oldRepresentative = coalition.representative;
        coalition.representative = newRepresentative;
        emit CoalitionRepresentativeChanged(coalitionId, oldRepresentative, newRepresentative);
    }

    function closeCoalition(bytes32 coalitionId) external {
        Coalition storage coalition = _activeCoalition(coalitionId);
        if (msg.sender != coalition.founder) revert NotFounder();

        coalition.active = false;
        emit CoalitionClosed(coalitionId);
    }

    function isActiveMember(bytes32 coalitionId, address wallet) external view returns (bool) {
        Coalition storage coalition = coalitions[coalitionId];
        return coalition.active && members[coalitionId][wallet] && identityRegistry.isVerified(wallet);
    }

    function _requireVerified(address wallet) internal view {
        if (!identityRegistry.isVerified(wallet)) revert NotVerifiedMember(wallet);
    }

    function _existingCoalition(bytes32 coalitionId) internal view returns (Coalition storage coalition) {
        coalition = coalitions[coalitionId];
        if (coalition.founder == address(0)) revert CoalitionNotFound(coalitionId);
    }

    function _activeCoalition(bytes32 coalitionId) internal view returns (Coalition storage coalition) {
        coalition = _existingCoalition(coalitionId);
        if (!coalition.active) revert CoalitionInactive(coalitionId);
    }
}
