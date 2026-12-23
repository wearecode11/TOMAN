// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {OracleRegistry} from "./OracleRegistry.sol";
import {ConsentRegistry} from "./ConsentRegistry.sol";

/// @title AttestationVerifier
/// @notice Verifies threshold-signed, typed oracle claims and anchors only minimal metadata.
/// @dev Signers sign the EIP-712 digest exposed by digest(). Raw evidence and PII remain off-chain.
contract AttestationVerifier is AccessControl {
    bytes32 public constant ATTESTATION_ADMIN_ROLE = keccak256("ATTESTATION_ADMIN_ROLE");

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant ATTESTATION_TYPEHASH = keccak256(
        "Attestation(bytes32 attestationId,bytes32 subjectCommitment,bytes32 claimType,bytes32 claimValueHash,bytes32 purposeHash,bytes32 scopesHash,bytes32 consentId,uint64 issuedAt,uint64 expiresAt,uint64 nonce,bytes32 evidenceHash,uint32 schemaVersion)"
    );
    bytes32 private constant NAME_HASH = keccak256("TOMAN Attestation Verifier");
    bytes32 private constant VERSION_HASH = keccak256("1");

    struct Attestation {
        bytes32 attestationId;
        bytes32 subjectCommitment;
        bytes32 claimType;
        bytes32 claimValueHash;
        bytes32 purposeHash;
        bytes32 scopesHash;
        bytes32 consentId;
        uint64 issuedAt;
        uint64 expiresAt;
        uint64 nonce;
        bytes32 evidenceHash;
        uint32 schemaVersion;
    }

    struct StoredAttestation {
        bytes32 subjectCommitment;
        bytes32 claimType;
        bytes32 claimValueHash;
        bytes32 issuerSetHash;
        uint64 issuedAt;
        uint64 expiresAt;
        uint32 schemaVersion;
        bool revoked;
    }

    OracleRegistry public immutable oracleRegistry;
    ConsentRegistry public immutable consentRegistry;
    mapping(bytes32 attestationId => StoredAttestation) private _attestations;
    // Snapshot the actual signers at acceptance; later registry changes must not rewrite provenance.
    mapping(bytes32 attestationId => mapping(address signer => bool)) public isAttestationSigner;
    mapping(bytes32 => mapping(uint64 => bool)) public usedNonce;
    mapping(bytes32 claimType => bool required) public consentRequiredForClaim;
    /// @notice Maximum permitted lifetime in seconds; zero means the claim type is disabled.
    mapping(bytes32 claimType => uint64 maxLifetime) public maxAttestationLifetime;
    mapping(bytes32 attestationId => bool) public consumedAttestationId;

    error InvalidAttestation();
    error AttestationAlreadyConsumed(bytes32 attestationId);
    error AttestationExpired(bytes32 attestationId);
    error AttestationNotFound(bytes32 attestationId);
    error AttestationIsRevoked(bytes32 attestationId);
    error SignatureCountMismatch();
    error InvalidOracleSignature(address expected, address recovered);
    error NonceAlreadyUsed(bytes32 subjectAndClaim, uint64 nonce);
    error UnauthorizedRevocation();
    error RequesterMustBeCaller();
    error ClaimValidityPolicyNotConfigured(bytes32 claimType);
    error AttestationLifetimeTooLong(uint64 supplied, uint64 maximum);

    event AttestationAccepted(
        bytes32 indexed attestationId,
        bytes32 indexed subjectCommitment,
        bytes32 indexed claimType,
        bytes32 claimValueHash,
        bytes32 issuerSetHash,
        uint64 issuedAt,
        uint64 expiresAt,
        uint32 schemaVersion
    );
    event AttestationRevoked(bytes32 indexed attestationId, address indexed revoker);
    event ConsentRequirementChanged(bytes32 indexed claimType, bool required);
    event ClaimValidityPolicyChanged(bytes32 indexed claimType, uint64 maxLifetime);

    constructor(
        address admin,
        address attestationAdmin,
        OracleRegistry oracleRegistry_,
        ConsentRegistry consentRegistry_
    ) {
        require(admin != address(0) && attestationAdmin != address(0), "zero admin");
        require(address(oracleRegistry_) != address(0) && address(consentRegistry_) != address(0), "zero registry");
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ATTESTATION_ADMIN_ROLE, attestationAdmin);
        oracleRegistry = oracleRegistry_;
        consentRegistry = consentRegistry_;
    }

    function digest(Attestation calldata a) public view returns (bytes32) {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                NAME_HASH,
                VERSION_HASH,
                block.chainid,
                address(this)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                ATTESTATION_TYPEHASH,
                a.attestationId,
                a.subjectCommitment,
                a.claimType,
                a.claimValueHash,
                a.purposeHash,
                a.scopesHash,
                a.consentId,
                a.issuedAt,
                a.expiresAt,
                a.nonce,
                a.evidenceHash,
                a.schemaVersion
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    /// @notice Configure whether a claim family always requires valid user consent.
    function setConsentRequired(bytes32 claimType, bool required)
        external
        onlyRole(ATTESTATION_ADMIN_ROLE)
    {
        require(claimType != bytes32(0), "zero claim");
        consentRequiredForClaim[claimType] = required;
        emit ConsentRequirementChanged(claimType, required);
    }

    /// @notice Set the mandatory maximum lifetime for a claim family. Zero is not permitted.
    function setMaxAttestationLifetime(bytes32 claimType, uint64 maxLifetime)
        external
        onlyRole(ATTESTATION_ADMIN_ROLE)
    {
        require(claimType != bytes32(0) && maxLifetime > 0, "invalid validity policy");
        maxAttestationLifetime[claimType] = maxLifetime;
        emit ClaimValidityPolicyChanged(claimType, maxLifetime);
    }

    /// @notice Verify a threshold of distinct, authorized oracle signatures and consume its nonce.
    function verifyAndStore(
        Attestation calldata a,
        address requester,
        address[] calldata signers,
        bytes[] calldata signatures
    ) external returns (bytes32) {
        if (
            a.attestationId == bytes32(0) || a.subjectCommitment == bytes32(0)
                || a.claimType == bytes32(0) || a.claimValueHash == bytes32(0)
                || a.issuedAt > block.timestamp || a.expiresAt <= block.timestamp
                || a.expiresAt <= a.issuedAt || a.schemaVersion == 0 || requester == address(0)
        ) revert InvalidAttestation();
        uint64 maxLifetime = maxAttestationLifetime[a.claimType];
        if (maxLifetime == 0) revert ClaimValidityPolicyNotConfigured(a.claimType);
        uint64 suppliedLifetime = a.expiresAt - a.issuedAt;
        if (suppliedLifetime > maxLifetime) {
            revert AttestationLifetimeTooLong(suppliedLifetime, maxLifetime);
        }
        if (consumedAttestationId[a.attestationId]) {
            revert AttestationAlreadyConsumed(a.attestationId);
        }
        if (msg.sender != requester) revert RequesterMustBeCaller();
        if (signers.length != signatures.length) revert SignatureCountMismatch();

        bytes32 subjectClaim = keccak256(abi.encode(a.subjectCommitment, a.claimType));
        if (usedNonce[subjectClaim][a.nonce]) revert NonceAlreadyUsed(subjectClaim, a.nonce);

        if (consentRequiredForClaim[a.claimType]) {
            if (a.consentId == bytes32(0) || a.purposeHash == bytes32(0) || a.scopesHash == bytes32(0)) {
                revert InvalidAttestation();
            }
            consentRegistry.consumeConsent(
                a.consentId, a.subjectCommitment, requester, a.purposeHash, a.scopesHash
            );
        } else if (a.consentId != bytes32(0)) {
            revert InvalidAttestation();
        }

        bytes32 signedDigest = digest(a);
        for (uint256 i; i < signers.length; ++i) {
            address recovered = ECDSA.recover(signedDigest, signatures[i]);
            if (recovered != signers[i]) {
                revert InvalidOracleSignature(signers[i], recovered);
            }
        }
        oracleRegistry.verifyQuorum(a.claimType, signers);

        consumedAttestationId[a.attestationId] = true;
        usedNonce[subjectClaim][a.nonce] = true;

        bytes32 issuerSetHash = keccak256(abi.encode(signers));
        _attestations[a.attestationId] = StoredAttestation({
            subjectCommitment: a.subjectCommitment,
            claimType: a.claimType,
            claimValueHash: a.claimValueHash,
            issuerSetHash: issuerSetHash,
            issuedAt: a.issuedAt,
            expiresAt: a.expiresAt,
            schemaVersion: a.schemaVersion,
            revoked: false
        });
        for (uint256 i; i < signers.length; ++i) {
            isAttestationSigner[a.attestationId][signers[i]] = true;
        }

        emit AttestationAccepted(
            a.attestationId,
            a.subjectCommitment,
            a.claimType,
            a.claimValueHash,
            issuerSetHash,
            a.issuedAt,
            a.expiresAt,
            a.schemaVersion
        );
        return a.attestationId;
    }

    /// @notice Issuer or designated admin may revoke a claim; downstream consumers must re-check.
    function revoke(bytes32 attestationId) external {
        StoredAttestation storage a = _attestations[attestationId];
        if (a.subjectCommitment == bytes32(0)) revert AttestationNotFound(attestationId);
        if (!hasRole(ATTESTATION_ADMIN_ROLE, msg.sender) && !isAttestationSigner[attestationId][msg.sender]) {
            revert UnauthorizedRevocation();
        }
        if (!a.revoked) {
            a.revoked = true;
            emit AttestationRevoked(attestationId, msg.sender);
        }
    }

    function isValid(bytes32 attestationId, bytes32 subjectCommitment, bytes32 claimType)
        external
        view
        returns (bool)
    {
        StoredAttestation memory a = _attestations[attestationId];
        return a.subjectCommitment == subjectCommitment && a.claimType == claimType
            && !a.revoked && a.expiresAt >= block.timestamp;
    }

    function getAttestation(bytes32 attestationId)
        external
        view
        returns (StoredAttestation memory)
    {
        StoredAttestation memory a = _attestations[attestationId];
        if (a.subjectCommitment == bytes32(0)) revert AttestationNotFound(attestationId);
        return a;
    }
}
