// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

interface ITomanEmergencyMarginEngine {
    function pauseEngine() external;
    function setEmergencySettlementPrice(bytes32 marketId, uint256 priceWad, uint64 validUntil) external;
}

interface ITomanEmergencyToken {
    function pause() external;
    function unpause() external;
    function emergencyFreezeAccount(address account, bytes32 reasonHash, uint64 freezeUntil) external;
    function emergencyUnfreezeAccount(address account, bytes32 reasonHash) external;
    function resolveFreezeAppeal(
        address account,
        uint64 appealId,
        bool release,
        bytes32 decisionHash
    ) external;
}

/// @title TomanEmergencyCouncil
/// @notice A separate 3-of-5 emergency-signature council with narrowly scoped token safety powers.
/// @dev It cannot mint, burn, transfer, seize, or withdraw assets. Signer changes require the governance timelock.
contract TomanEmergencyCouncil is AccessControl, EIP712 {
    uint8 public constant SIGNER_COUNT = 5;
    uint8 public constant SIGNATURE_THRESHOLD = 3;
    uint64 public constant MAX_SIGNATURE_VALIDITY = 1 hours;
    uint64 public constant MAX_FREEZE_DURATION = 72 hours;

    bytes32 public constant PAUSE_TYPEHASH =
        keccak256("EmergencyPause(uint256 nonce,bytes32 reasonHash,uint64 validUntil)");
    bytes32 public constant UNPAUSE_TYPEHASH =
        keccak256("EmergencyUnpause(uint256 nonce,bytes32 reasonHash,uint64 validUntil)");
    bytes32 public constant FREEZE_TYPEHASH =
        keccak256("EmergencyFreeze(uint256 nonce,address account,bytes32 reasonHash,uint64 freezeUntil,uint64 validUntil)");
    bytes32 public constant UNFREEZE_TYPEHASH =
        keccak256("EmergencyUnfreeze(uint256 nonce,address account,bytes32 reasonHash,uint64 validUntil)");
    bytes32 public constant APPEAL_TYPEHASH =
        keccak256("FreezeAppealResolution(uint256 nonce,address account,uint64 appealId,bool release,bytes32 decisionHash,uint64 validUntil)");
    bytes32 public constant MARGIN_PAUSE_TYPEHASH =
        keccak256("EmergencyMarginPause(uint256 nonce,bytes32 reasonHash,uint64 validUntil)");
    bytes32 public constant MARGIN_SETTLEMENT_PRICE_TYPEHASH = keccak256(
        "EmergencyMarginSettlementPrice(uint256 nonce,bytes32 marketId,uint256 priceWad,uint64 settlementValidUntil,uint64 authorizationValidUntil,bytes32 reasonHash)"
    );

    ITomanEmergencyToken public immutable token;
    ITomanEmergencyMarginEngine public marginEngine;
    address[5] private _signers;
    mapping(address signer => bool enabled) public emergencySigners;
    uint256 public nonce;

    error ZeroAddress();
    error InvalidSigner(address signer);
    error DuplicateSigner(address signer);
    error UnknownSigner(address signer);
    error InvalidReasonHash();
    error InvalidValidityWindow(uint64 validUntil);
    error InvalidFreezeWindow(uint64 freezeUntil);
    error InsufficientSignatures(uint256 supplied, uint256 required);
    error TooManySignatures(uint256 supplied);
    error SignersNotStrictlyAscending();
    error UnauthorizedEmergencySigner(address signer);
    error MarginEngineAlreadyConfigured();
    error MarginEngineNotConfigured();
    error InvalidMarginEngine(address engine);

    event EmergencySignerReplaced(address indexed previousSigner, address indexed newSigner);
    event MarginEngineConfigured(address indexed marginEngine);
    event EmergencyMarginPaused(bytes32 indexed reasonHash, uint256 indexed nonce, address indexed submitter, uint8 approvals);
    event EmergencyMarginSettlementPriceSet(
        bytes32 indexed marketId,
        uint256 priceWad,
        uint64 settlementValidUntil,
        bytes32 indexed reasonHash,
        uint256 nonce,
        address submitter,
        uint8 approvals
    );
    event EmergencyPaused(bytes32 indexed reasonHash, uint256 indexed nonce, address indexed submitter, uint8 approvals);
    event EmergencyUnpaused(bytes32 indexed reasonHash, uint256 indexed nonce, address indexed submitter, uint8 approvals);
    event EmergencyAccountFrozen(
        address indexed account,
        bytes32 indexed reasonHash,
        uint64 freezeUntil,
        uint256 indexed nonce,
        address submitter,
        uint8 approvals
    );
    event EmergencyAccountUnfrozen(
        address indexed account,
        bytes32 indexed reasonHash,
        uint256 indexed nonce,
        address submitter,
        uint8 approvals
    );
    event FreezeAppealResolved(
        address indexed account,
        uint64 indexed appealId,
        bool released,
        bytes32 decisionHash,
        uint256 nonce,
        address submitter,
        uint8 approvals
    );

    constructor(address admin, address tokenAddress, address[5] memory initialSigners)
        EIP712("TOMAN Emergency Council", "1")
    {
        if (admin == address(0) || tokenAddress == address(0)) revert ZeroAddress();
        token = ITomanEmergencyToken(tokenAddress);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);

        for (uint256 i; i < SIGNER_COUNT; ++i) {
            address signer = initialSigners[i];
            if (signer == address(0) || signer == admin || signer.code.length != 0) revert InvalidSigner(signer);
            if (emergencySigners[signer]) revert DuplicateSigner(signer);
            emergencySigners[signer] = true;
            _signers[i] = signer;
        }
    }

    /// @notice Replaces one member while preserving exactly five signers and a fixed 3-of-5 threshold.
    /// @dev On the deployed system DEFAULT_ADMIN_ROLE belongs only to the 72-hour governance timelock.
    function replaceSigner(address previousSigner, address newSigner) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (!emergencySigners[previousSigner]) revert UnknownSigner(previousSigner);
        if (
            newSigner == address(0) ||
            newSigner == msg.sender ||
            newSigner == address(this) ||
            newSigner == address(token) ||
            newSigner.code.length != 0
        ) revert InvalidSigner(newSigner);
        if (emergencySigners[newSigner]) revert DuplicateSigner(newSigner);

        for (uint256 i; i < SIGNER_COUNT; ++i) {
            if (_signers[i] == previousSigner) {
                _signers[i] = newSigner;
                break;
            }
        }

        emergencySigners[previousSigner] = false;
        emergencySigners[newSigner] = true;
        emit EmergencySignerReplaced(previousSigner, newSigner);
    }

    function signerAt(uint256 index) external view returns (address) {
        return _signers[index];
    }

    function pauseDigest(bytes32 reasonHash, uint64 validUntil) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(PAUSE_TYPEHASH, nonce, reasonHash, validUntil)));
    }

    function unpauseDigest(bytes32 reasonHash, uint64 validUntil) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(UNPAUSE_TYPEHASH, nonce, reasonHash, validUntil)));
    }

    function freezeDigest(
        address account,
        bytes32 reasonHash,
        uint64 freezeUntil,
        uint64 validUntil
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(FREEZE_TYPEHASH, nonce, account, reasonHash, freezeUntil, validUntil))
        );
    }

    function unfreezeDigest(address account, bytes32 reasonHash, uint64 validUntil)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(UNFREEZE_TYPEHASH, nonce, account, reasonHash, validUntil))
        );
    }

    function appealResolutionDigest(
        address account,
        uint64 appealId,
        bool release,
        bytes32 decisionHash,
        uint64 validUntil
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    APPEAL_TYPEHASH,
                    nonce,
                    account,
                    appealId,
                    release,
                    decisionHash,
                    validUntil
                )
            )
        );
    }


    /// @notice Bind the isolated-margin engine once. The council can only pause it; only Timelock can unpause.
    function setMarginEngine(address engine) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (address(marginEngine) != address(0)) revert MarginEngineAlreadyConfigured();
        if (engine == address(0) || engine.code.length == 0) revert InvalidMarginEngine(engine);
        marginEngine = ITomanEmergencyMarginEngine(engine);
        emit MarginEngineConfigured(engine);
    }

    function marginPauseDigest(bytes32 reasonHash, uint64 validUntil) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(MARGIN_PAUSE_TYPEHASH, nonce, reasonHash, validUntil)));
    }

    function pauseMarginEngine(bytes32 reasonHash, uint64 validUntil, bytes[] calldata signatures) external {
        _checkAction(reasonHash, validUntil);
        if (address(marginEngine) == address(0)) revert MarginEngineNotConfigured();
        uint256 actionNonce = nonce;
        _verifyThreshold(marginPauseDigest(reasonHash, validUntil), signatures);
        nonce = actionNonce + 1;
        marginEngine.pauseEngine();
        emit EmergencyMarginPaused(reasonHash, actionNonce, msg.sender, uint8(signatures.length));
    }

    function marginSettlementPriceDigest(
        bytes32 marketId,
        uint256 priceWad,
        uint64 settlementValidUntil,
        uint64 authorizationValidUntil,
        bytes32 reasonHash
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    MARGIN_SETTLEMENT_PRICE_TYPEHASH,
                    nonce,
                    marketId,
                    priceWad,
                    settlementValidUntil,
                    authorizationValidUntil,
                    reasonHash
                )
            )
        );
    }

    /// @notice Apply a short-lived settlement price after a market circuit breaker, using 3-of-5 signatures.
    /// @dev The signing deadline and the settlement-price expiry are separate: the former is short,
    ///      while the latter is bounded by the MarginEngine to at most 24 hours.
    function setMarginEmergencySettlementPrice(
        bytes32 marketId,
        uint256 priceWad,
        uint64 settlementValidUntil,
        uint64 authorizationValidUntil,
        bytes32 reasonHash,
        bytes[] calldata signatures
    ) external {
        _checkAction(reasonHash, authorizationValidUntil);
        if (address(marginEngine) == address(0)) revert MarginEngineNotConfigured();
        uint256 actionNonce = nonce;
        _verifyThreshold(
            marginSettlementPriceDigest(
                marketId,
                priceWad,
                settlementValidUntil,
                authorizationValidUntil,
                reasonHash
            ),
            signatures
        );
        nonce = actionNonce + 1;
        marginEngine.setEmergencySettlementPrice(marketId, priceWad, settlementValidUntil);
        emit EmergencyMarginSettlementPriceSet(
            marketId,
            priceWad,
            settlementValidUntil,
            reasonHash,
            actionNonce,
            msg.sender,
            uint8(signatures.length)
        );
    }

    function pauseToken(bytes32 reasonHash, uint64 validUntil, bytes[] calldata signatures) external {
        _checkAction(reasonHash, validUntil);
        uint256 actionNonce = nonce;
        _verifyThreshold(pauseDigest(reasonHash, validUntil), signatures);
        nonce = actionNonce + 1;
        token.pause();
        emit EmergencyPaused(reasonHash, actionNonce, msg.sender, uint8(signatures.length));
    }

    function unpauseToken(bytes32 reasonHash, uint64 validUntil, bytes[] calldata signatures) external {
        _checkAction(reasonHash, validUntil);
        uint256 actionNonce = nonce;
        _verifyThreshold(unpauseDigest(reasonHash, validUntil), signatures);
        nonce = actionNonce + 1;
        token.unpause();
        emit EmergencyUnpaused(reasonHash, actionNonce, msg.sender, uint8(signatures.length));
    }

    function freezeAccount(
        address account,
        bytes32 reasonHash,
        uint64 freezeUntil,
        uint64 validUntil,
        bytes[] calldata signatures
    ) external {
        if (account == address(0)) revert ZeroAddress();
        _checkAction(reasonHash, validUntil);
        if (freezeUntil <= block.timestamp || freezeUntil > block.timestamp + MAX_FREEZE_DURATION) {
            revert InvalidFreezeWindow(freezeUntil);
        }
        uint256 actionNonce = nonce;
        _verifyThreshold(freezeDigest(account, reasonHash, freezeUntil, validUntil), signatures);
        nonce = actionNonce + 1;
        token.emergencyFreezeAccount(account, reasonHash, freezeUntil);
        emit EmergencyAccountFrozen(
            account,
            reasonHash,
            freezeUntil,
            actionNonce,
            msg.sender,
            uint8(signatures.length)
        );
    }

    function unfreezeAccount(
        address account,
        bytes32 reasonHash,
        uint64 validUntil,
        bytes[] calldata signatures
    ) external {
        if (account == address(0)) revert ZeroAddress();
        _checkAction(reasonHash, validUntil);
        uint256 actionNonce = nonce;
        _verifyThreshold(unfreezeDigest(account, reasonHash, validUntil), signatures);
        nonce = actionNonce + 1;
        token.emergencyUnfreezeAccount(account, reasonHash);
        emit EmergencyAccountUnfrozen(
            account,
            reasonHash,
            actionNonce,
            msg.sender,
            uint8(signatures.length)
        );
    }

    /// @notice Resolves the latest on-chain appeal. An accepted appeal releases only the emergency freeze;
    ///         it cannot override a longer-term freeze approved by dual-chamber governance.
    function resolveAppeal(
        address account,
        uint64 appealId,
        bool release,
        bytes32 decisionHash,
        uint64 validUntil,
        bytes[] calldata signatures
    ) external {
        if (account == address(0)) revert ZeroAddress();
        _checkAction(decisionHash, validUntil);
        uint256 actionNonce = nonce;
        _verifyThreshold(
            appealResolutionDigest(account, appealId, release, decisionHash, validUntil),
            signatures
        );
        nonce = actionNonce + 1;
        token.resolveFreezeAppeal(account, appealId, release, decisionHash);
        emit FreezeAppealResolved(
            account,
            appealId,
            release,
            decisionHash,
            actionNonce,
            msg.sender,
            uint8(signatures.length)
        );
    }

    function _checkAction(bytes32 reasonHash, uint64 validUntil) internal view {
        if (reasonHash == bytes32(0)) revert InvalidReasonHash();
        if (
            validUntil < block.timestamp ||
            validUntil > block.timestamp + MAX_SIGNATURE_VALIDITY
        ) revert InvalidValidityWindow(validUntil);
    }

    function _verifyThreshold(bytes32 digest, bytes[] calldata signatures) internal view {
        if (signatures.length < SIGNATURE_THRESHOLD) {
            revert InsufficientSignatures(signatures.length, SIGNATURE_THRESHOLD);
        }
        if (signatures.length > SIGNER_COUNT) revert TooManySignatures(signatures.length);

        address previousSigner;
        for (uint256 i; i < signatures.length; ++i) {
            address recovered = ECDSA.recover(digest, signatures[i]);
            if (recovered <= previousSigner) revert SignersNotStrictlyAscending();
            if (!emergencySigners[recovered]) revert UnauthorizedEmergencySigner(recovered);
            previousSigner = recovered;
        }
    }
}
