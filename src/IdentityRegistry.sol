// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

interface IHolderAssemblyIdentityHooks {
    function onMemberAdded(address account) external;
    function onMemberRevoked(address account) external;
    function onMemberWalletReplaced(address oldWallet, address newWallet) external;
}

/// @title IdentityRegistry
/// @notice Maps one active, off-chain-verified identity commitment to one wallet.
/// @dev Never store names, national IDs, document numbers, or raw personal data on-chain.
///      Use a provider-generated, deterministic keyed commitment; a plain hash of an ID is unsafe.
contract IdentityRegistry is AccessControl {
    bytes32 public constant IDENTITY_ATTESTOR_ROLE = keccak256("IDENTITY_ATTESTOR_ROLE");

    address public holderAssembly;
    mapping(bytes32 identityCommitment => address wallet) public activeWalletForCommitment;
    mapping(address wallet => bytes32 identityCommitment) public identityCommitmentOf;

    error ZeroAddress();
    error ZeroCommitment();
    error ZeroReasonHash();
    error HolderAssemblyAlreadySet();
    error HolderAssemblyNotSet();
    error IdentityAlreadyActive(bytes32 identityCommitment);
    error WalletAlreadyVerified(address wallet);
    error WalletNotVerified(address wallet);
    error SameWallet();

    event HolderAssemblyConfigured(address indexed holderAssembly);
    event IdentityRegistered(bytes32 indexed identityCommitment, address indexed wallet, address indexed attestor);
    event IdentityRevoked(bytes32 indexed identityCommitment, address indexed wallet, bytes32 reasonHash, address indexed attestor);
    event IdentityWalletReplaced(
        bytes32 indexed identityCommitment,
        address indexed oldWallet,
        address indexed newWallet,
        bytes32 reasonHash,
        address attestor
    );

    constructor(address admin, address initialAttestor) {
        if (admin == address(0) || initialAttestor == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(IDENTITY_ATTESTOR_ROLE, initialAttestor);
    }

    function setHolderAssembly(address assemblyAddress) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (assemblyAddress == address(0)) revert ZeroAddress();
        if (holderAssembly != address(0)) revert HolderAssemblyAlreadySet();
        holderAssembly = assemblyAddress;
        emit HolderAssemblyConfigured(assemblyAddress);
    }

    /// @notice Attestor registers an identity after completing its external uniqueness checks.
    function registerIdentity(address wallet, bytes32 identityCommitment)
        external
        onlyRole(IDENTITY_ATTESTOR_ROLE)
    {
        if (wallet == address(0)) revert ZeroAddress();
        if (identityCommitment == bytes32(0)) revert ZeroCommitment();
        if (holderAssembly == address(0)) revert HolderAssemblyNotSet();
        if (activeWalletForCommitment[identityCommitment] != address(0)) {
            revert IdentityAlreadyActive(identityCommitment);
        }
        if (identityCommitmentOf[wallet] != bytes32(0)) revert WalletAlreadyVerified(wallet);

        activeWalletForCommitment[identityCommitment] = wallet;
        identityCommitmentOf[wallet] = identityCommitment;
        IHolderAssemblyIdentityHooks(holderAssembly).onMemberAdded(wallet);

        emit IdentityRegistered(identityCommitment, wallet, msg.sender);
    }

    function revokeIdentity(address wallet, bytes32 reasonHash)
        external
        onlyRole(IDENTITY_ATTESTOR_ROLE)
    {
        bytes32 commitment = identityCommitmentOf[wallet];
        if (commitment == bytes32(0)) revert WalletNotVerified(wallet);
        if (reasonHash == bytes32(0)) revert ZeroReasonHash();

        delete identityCommitmentOf[wallet];
        delete activeWalletForCommitment[commitment];
        IHolderAssemblyIdentityHooks(holderAssembly).onMemberRevoked(wallet);

        emit IdentityRevoked(commitment, wallet, reasonHash, msg.sender);
    }

    /// @notice Rotates a verified identity to a new wallet after an off-chain recovery review.
    function replaceWallet(address oldWallet, address newWallet, bytes32 reasonHash)
        external
        onlyRole(IDENTITY_ATTESTOR_ROLE)
    {
        if (newWallet == address(0)) revert ZeroAddress();
        if (oldWallet == newWallet) revert SameWallet();
        if (reasonHash == bytes32(0)) revert ZeroReasonHash();

        bytes32 commitment = identityCommitmentOf[oldWallet];
        if (commitment == bytes32(0)) revert WalletNotVerified(oldWallet);
        if (identityCommitmentOf[newWallet] != bytes32(0)) revert WalletAlreadyVerified(newWallet);

        delete identityCommitmentOf[oldWallet];
        identityCommitmentOf[newWallet] = commitment;
        activeWalletForCommitment[commitment] = newWallet;

        IHolderAssemblyIdentityHooks(holderAssembly).onMemberWalletReplaced(oldWallet, newWallet);
        emit IdentityWalletReplaced(commitment, oldWallet, newWallet, reasonHash, msg.sender);
    }

    function isVerified(address wallet) external view returns (bool) {
        return identityCommitmentOf[wallet] != bytes32(0);
    }
}
