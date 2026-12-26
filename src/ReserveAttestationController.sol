// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

interface IReserveBalanceSink {
    function reconcileAssetBalanceAt(
        bytes32 reportId,
        bytes32 assetId,
        uint256 verifiedQuantity,
        bytes32 evidenceHash,
        uint64 observedAt
    ) external;
}

/// @title ReserveAttestationController
/// @notice 3-of-N EIP-712 approval for a complete, timestamp-bound reserve custody snapshot.
/// @dev Signatures attest to off-chain custody evidence; they are not cryptographic proof of a bank balance.
contract ReserveAttestationController is AccessControl, EIP712 {
    uint8 public constant MAX_SIGNERS = 16;
    uint8 public constant MIN_SIGNATURE_THRESHOLD = 3;
    uint64 public constant MAX_ATTESTATION_LIFETIME = 1 hours;

    bytes32 public constant RESERVE_BALANCE_ATTESTATION_TYPEHASH = keccak256(
        "ReserveBalanceAttestation(bytes32 reportId,bytes32 assetId,uint256 verifiedQuantity,bytes32 evidenceHash,uint64 observedAt,uint64 validUntil,uint64 nonce)"
    );

    IReserveBalanceSink public immutable reserves;
    mapping(address signer => bool enabled) public reserveSigners;
    mapping(bytes32 assetId => uint64 nonce) public lastNonce;
    mapping(bytes32 reportId => bool used) public usedReportIds;
    uint8 public signerCount;
    uint8 public signatureThreshold;

    error ZeroAddress();
    error InvalidReserveRegistry();
    error InvalidSigner(address signer);
    error SignerAlreadyConfigured(address signer, bool enabled);
    error TooManySigners();
    error InvalidThreshold(uint8 supplied, uint8 signerCount);
    error InvalidAttestation();
    error AttestationExpired(uint64 validUntil);
    error AttestationValidityTooLong(uint64 validUntil, uint64 maximum);
    error DuplicateReport(bytes32 reportId);
    error InvalidAttestationNonce(bytes32 assetId, uint64 supplied, uint64 expected);
    error NonceExhausted(bytes32 assetId);
    error InsufficientSignatures(uint256 supplied, uint256 required);
    error TooManySignatures(uint256 supplied);
    error SignersNotStrictlyAscending();
    error UnauthorizedReserveSigner(address signer);

    event ReserveSignerChanged(address indexed signer, bool enabled, uint8 signerCount);
    event ReserveSignatureThresholdChanged(uint8 previousThreshold, uint8 newThreshold);
    event ReserveBalanceAttested(
        bytes32 indexed reportId,
        bytes32 indexed assetId,
        uint256 verifiedQuantity,
        bytes32 indexed evidenceHash,
        uint64 observedAt,
        uint64 nonce,
        uint8 signatures
    );

    constructor(
        address admin,
        address reserveRegistry,
        address[] memory initialSigners,
        uint8 initialThreshold
    ) EIP712("TOMAN Reserve Attestation", "1") {
        if (admin == address(0) || reserveRegistry == address(0)) revert ZeroAddress();
        if (reserveRegistry.code.length == 0) revert InvalidReserveRegistry();
        if (
            initialSigners.length < MIN_SIGNATURE_THRESHOLD ||
            initialSigners.length > MAX_SIGNERS ||
            initialThreshold < MIN_SIGNATURE_THRESHOLD ||
            initialThreshold > initialSigners.length
        ) revert InvalidThreshold(initialThreshold, uint8(initialSigners.length));

        reserves = IReserveBalanceSink(reserveRegistry);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);

        for (uint256 i; i < initialSigners.length; ++i) {
            address signer = initialSigners[i];
            if (signer == address(0) || signer == admin || signer.code.length != 0) {
                revert InvalidSigner(signer);
            }
            if (reserveSigners[signer]) revert SignerAlreadyConfigured(signer, true);
            reserveSigners[signer] = true;
            ++signerCount;
            emit ReserveSignerChanged(signer, true, signerCount);
        }
        signatureThreshold = initialThreshold;
        emit ReserveSignatureThresholdChanged(0, initialThreshold);
    }

    /// @notice Add or remove one reserve attestation signer. Production admin must be the dual-chamber Timelock.
    function setReserveSigner(address signer, bool enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (signer == address(0) || signer.code.length != 0) revert InvalidSigner(signer);
        if (reserveSigners[signer] == enabled) revert SignerAlreadyConfigured(signer, enabled);

        if (enabled) {
            if (signerCount >= MAX_SIGNERS) revert TooManySigners();
            reserveSigners[signer] = true;
            ++signerCount;
        } else {
            if (signerCount <= signatureThreshold) {
                revert InvalidThreshold(signatureThreshold, signerCount - 1);
            }
            reserveSigners[signer] = false;
            --signerCount;
        }
        emit ReserveSignerChanged(signer, enabled, signerCount);
    }

    /// @notice Change the signer quorum through delayed governance.
    function setSignatureThreshold(uint8 newThreshold) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (
            newThreshold < MIN_SIGNATURE_THRESHOLD ||
            newThreshold > signerCount ||
            newThreshold > MAX_SIGNERS
        ) revert InvalidThreshold(newThreshold, signerCount);
        uint8 previous = signatureThreshold;
        signatureThreshold = newThreshold;
        emit ReserveSignatureThresholdChanged(previous, newThreshold);
    }

    function digest(
        bytes32 reportId,
        bytes32 assetId,
        uint256 verifiedQuantity,
        bytes32 evidenceHash,
        uint64 observedAt,
        uint64 validUntil,
        uint64 nonce
    ) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(
            RESERVE_BALANCE_ATTESTATION_TYPEHASH,
            reportId,
            assetId,
            verifiedQuantity,
            evidenceHash,
            observedAt,
            validUntil,
            nonce
        )));
    }

    /// @notice Submit one full custody snapshot approved by the configured EOA signer quorum.
    /// @dev The signed observedAt is written to ReserveRegistry; delayed submission cannot renew freshness.
    function attestBalance(
        bytes32 reportId,
        bytes32 assetId,
        uint256 verifiedQuantity,
        bytes32 evidenceHash,
        uint64 observedAt,
        uint64 validUntil,
        uint64 nonce,
        bytes[] calldata signatures
    ) external {
        if (
            reportId == bytes32(0) ||
            assetId == bytes32(0) ||
            evidenceHash == bytes32(0) ||
            observedAt == 0 ||
            observedAt > block.timestamp ||
            validUntil <= observedAt
        ) revert InvalidAttestation();
        if (usedReportIds[reportId]) revert DuplicateReport(reportId);
        if (validUntil <= block.timestamp) revert AttestationExpired(validUntil);
        uint64 maximum = uint64(block.timestamp + MAX_ATTESTATION_LIFETIME);
        if (validUntil > maximum) revert AttestationValidityTooLong(validUntil, maximum);

        uint64 previousNonce = lastNonce[assetId];
        if (previousNonce == type(uint64).max) revert NonceExhausted(assetId);
        uint64 expectedNonce = previousNonce + 1;
        if (nonce != expectedNonce) revert InvalidAttestationNonce(assetId, nonce, expectedNonce);

        bytes32 messageDigest = digest(
            reportId,
            assetId,
            verifiedQuantity,
            evidenceHash,
            observedAt,
            validUntil,
            nonce
        );
        _verifySignatures(messageDigest, signatures);

        usedReportIds[reportId] = true;
        lastNonce[assetId] = nonce;
        reserves.reconcileAssetBalanceAt(
            reportId,
            assetId,
            verifiedQuantity,
            evidenceHash,
            observedAt
        );

        emit ReserveBalanceAttested(
            reportId,
            assetId,
            verifiedQuantity,
            evidenceHash,
            observedAt,
            nonce,
            uint8(signatures.length)
        );
    }

    function _verifySignatures(bytes32 messageDigest, bytes[] calldata signatures) internal view {
        uint256 required = signatureThreshold;
        if (signatures.length < required) {
            revert InsufficientSignatures(signatures.length, required);
        }
        if (signatures.length > signerCount || signatures.length > MAX_SIGNERS) {
            revert TooManySignatures(signatures.length);
        }

        address previousSigner;
        for (uint256 i; i < signatures.length; ++i) {
            address signer = ECDSA.recover(messageDigest, signatures[i]);
            if (signer == address(0) || signer <= previousSigner) {
                revert SignersNotStrictlyAscending();
            }
            if (!reserveSigners[signer]) revert UnauthorizedReserveSigner(signer);
            previousSigner = signer;
        }
    }
}
