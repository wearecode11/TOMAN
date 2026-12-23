// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// @title ConsentRegistry
/// @notice Purpose-, scope-, requester-, and time-bound user consent for data claims.
/// @dev Detailed consent evidence and raw personal data must remain off-chain.
contract ConsentRegistry is AccessControl {
    bytes32 public constant CONSENT_CONSUMER_ROLE = keccak256("CONSENT_CONSUMER_ROLE");

    struct Consent {
        address subjectWallet;
        address requester;
        bytes32 subjectCommitment;
        bytes32 purposeHash;
        bytes32 scopesHash;
        uint64 expiresAt;
        uint32 maxUses;
        uint32 uses;
        bool revoked;
    }

    mapping(bytes32 consentId => Consent) private _consents;

    error ZeroAddress();
    error InvalidConsent();
    error ConsentAlreadyExists(bytes32 consentId);
    error ConsentUnavailable(bytes32 consentId);
    error ConsentScopeMismatch(bytes32 consentId);

    event ConsentGranted(
        bytes32 indexed consentId,
        bytes32 indexed subjectCommitment,
        address indexed requester,
        bytes32 purposeHash,
        bytes32 scopesHash,
        uint64 expiresAt,
        uint32 maxUses
    );
    event ConsentRevoked(bytes32 indexed consentId);
    event ConsentConsumed(bytes32 indexed consentId, address indexed consumer, uint32 uses);

    constructor(address admin, address consentConsumer) {
        if (admin == address(0) || consentConsumer == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(CONSENT_CONSUMER_ROLE, consentConsumer);
    }

    /// @notice The subject wallet grants a unique consent; consentId should be random and non-reusable.
    function grantConsent(
        bytes32 consentId,
        bytes32 subjectCommitment,
        address requester,
        bytes32 purposeHash,
        bytes32 scopesHash,
        uint64 expiresAt,
        uint32 maxUses
    ) external {
        if (
            consentId == bytes32(0) || subjectCommitment == bytes32(0) || requester == address(0)
                || purposeHash == bytes32(0) || scopesHash == bytes32(0) || maxUses == 0
                || expiresAt <= block.timestamp
        ) revert InvalidConsent();
        if (_consents[consentId].subjectWallet != address(0)) {
            revert ConsentAlreadyExists(consentId);
        }

        _consents[consentId] = Consent({
            subjectWallet: msg.sender,
            requester: requester,
            subjectCommitment: subjectCommitment,
            purposeHash: purposeHash,
            scopesHash: scopesHash,
            expiresAt: expiresAt,
            maxUses: maxUses,
            uses: 0,
            revoked: false
        });

        emit ConsentGranted(
            consentId, subjectCommitment, requester, purposeHash, scopesHash, expiresAt, maxUses
        );
    }

    function revokeConsent(bytes32 consentId) external {
        Consent storage consent = _consents[consentId];
        if (consent.subjectWallet == address(0) || consent.subjectWallet != msg.sender) {
            revert ConsentUnavailable(consentId);
        }
        if (!consent.revoked) {
            consent.revoked = true;
            emit ConsentRevoked(consentId);
        }
    }

    /// @notice Called by an authorized verifier immediately before accepting a consent-bound claim.
    function consumeConsent(
        bytes32 consentId,
        bytes32 subjectCommitment,
        address requester,
        bytes32 purposeHash,
        bytes32 scopesHash
    ) external onlyRole(CONSENT_CONSUMER_ROLE) {
        Consent storage consent = _consents[consentId];
        if (
            consent.subjectWallet == address(0) || consent.revoked
                || block.timestamp > consent.expiresAt || consent.uses >= consent.maxUses
                || consent.requester != requester
        ) revert ConsentUnavailable(consentId);
        if (
            consent.subjectCommitment != subjectCommitment || consent.purposeHash != purposeHash
                || consent.scopesHash != scopesHash
        ) revert ConsentScopeMismatch(consentId);

        consent.uses += 1;
        emit ConsentConsumed(consentId, msg.sender, consent.uses);
    }

    function getConsent(bytes32 consentId) external view returns (Consent memory) {
        return _consents[consentId];
    }
}
