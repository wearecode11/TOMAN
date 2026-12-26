// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

interface ITomanWrappedBridgeToken {
    function mint(address to, uint256 amount) external;
    function burn(uint256 amount) external;
}

/// @title TomanBridge
/// @notice Quorum-attested lock/mint and burn/release bridge endpoint for TOMAN.
/// @dev Deploy one canonical endpoint on the TOMAN origin chain and one wrapped endpoint per
///      destination chain. Validators sign the destination endpoint's EIP-712 digest.
///      The contract deliberately contains no generic asset withdrawal or arbitrary-call path.
contract TomanBridge is AccessControl, Pausable, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    uint8 public constant LOCK_AND_MINT = 1;
    uint8 public constant BURN_AND_RELEASE = 2;
    uint8 public constant MIN_VALIDATORS = 3;
    uint8 public constant MAX_VALIDATORS = 10;
    uint64 public constant MESSAGE_TTL = 7 days;

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 public constant UNPAUSER_ROLE = keccak256("UNPAUSER_ROLE");
    bytes32 public constant MESSAGE_TYPEHASH = keccak256(
        "BridgeMessage(uint8 action,uint256 originChainId,uint256 sourceChainId,uint256 destinationChainId,address sourceBridge,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil)"
    );

    struct Route {
        address peer;
        uint128 maxTransfer;
        uint128 dailyLimit;
        bool enabled;
    }

    struct BridgeMessage {
        uint8 action;
        uint256 originChainId;
        uint256 sourceChainId;
        uint256 destinationChainId;
        address sourceBridge;
        address destinationBridge;
        address sender;
        address recipient;
        uint256 amount;
        uint256 nonce;
        uint64 validUntil;
    }

    IERC20 public immutable asset;
    bool public immutable canonicalMode;
    uint256 public immutable originChainId;

    uint256 public totalLocked;
    mapping(uint256 destinationChainId => Route route) public routes;
    mapping(uint256 chainId => uint256 nonce) public outboundNonce;
    mapping(bytes32 messageId => bool processed) public processedMessages;
    mapping(bytes32 nonceKey => bool consumed) public consumedNonces;
    mapping(uint256 chainId => mapping(uint256 day => uint256 amount)) public spentPerDay;

    mapping(address validator => bool enabled) public validators;
    uint8 public validatorCount;
    uint8 public signatureThreshold;

    error ZeroAddress();
    error InvalidAsset();
    error InvalidOriginChain();
    error InvalidMode();
    error InvalidRoute(uint256 chainId);
    error InvalidRouteLimits();
    error InvalidValidator(address validator);
    error DuplicateValidator(address validator);
    error UnknownValidator(address validator);
    error InvalidThreshold(uint8 threshold, uint8 count);
    error InvalidAmount();
    error AmountAboveRouteLimit(uint256 amount, uint256 maximum);
    error DailyLimitExceeded(uint256 chainId, uint256 requested, uint256 remaining);
    error WrongMessageAction(uint8 action);
    error WrongMessageRoute();
    error InvalidMessage();
    error MessageExpired(uint64 validUntil);
    error MessageAlreadyProcessed(bytes32 messageId);
    error MessageNonceAlreadyProcessed(bytes32 nonceKey);
    error InsufficientLockedBalance(uint256 requested, uint256 available);
    error InexactTokenTransfer(uint256 expected, uint256 received);
    error InsufficientSignatures(uint256 supplied, uint256 required);
    error TooManySignatures(uint256 supplied);
    error SignersNotStrictlyAscending();
    error UnauthorizedValidator(address validator);

    event RouteConfigured(
        uint256 indexed chainId,
        address indexed peer,
        uint128 maxTransfer,
        uint128 dailyLimit,
        bool enabled
    );
    event ValidatorConfigured(address indexed validator, bool enabled, uint8 validatorCount);
    event SignatureThresholdChanged(uint8 previousThreshold, uint8 newThreshold);
    event BridgePaused(address indexed account);
    event BridgeUnpaused(address indexed account);
    event BridgeMessageSent(
        bytes32 indexed messageId,
        uint8 indexed action,
        uint256 indexed destinationChainId,
        address destinationBridge,
        address sender,
        address recipient,
        uint256 amount,
        uint256 nonce,
        uint64 validUntil
    );
    event BridgeMessageExecuted(
        bytes32 indexed messageId,
        uint8 indexed action,
        uint256 indexed sourceChainId,
        address recipient,
        uint256 amount,
        uint8 approvals
    );

    constructor(
        address governance,
        address emergencyPauser,
        address assetAddress,
        bool isCanonical,
        uint256 canonicalOriginChainId,
        address[] memory initialValidators,
        uint8 initialThreshold
    ) EIP712("TOMAN Bridge", "1") {
        if (governance == address(0) || emergencyPauser == address(0) || assetAddress == address(0)) {
            revert ZeroAddress();
        }
        if (assetAddress.code.length == 0) revert InvalidAsset();
        if (
            canonicalOriginChainId == 0 ||
            (isCanonical && canonicalOriginChainId != block.chainid) ||
            (!isCanonical && canonicalOriginChainId == block.chainid)
        ) revert InvalidOriginChain();
        if (
            initialValidators.length < MIN_VALIDATORS ||
            initialValidators.length > MAX_VALIDATORS ||
            initialThreshold < MIN_VALIDATORS ||
            initialThreshold > initialValidators.length
        ) revert InvalidThreshold(initialThreshold, uint8(initialValidators.length));

        asset = IERC20(assetAddress);
        canonicalMode = isCanonical;
        originChainId = canonicalOriginChainId;

        _grantRole(DEFAULT_ADMIN_ROLE, governance);
        _grantRole(PAUSER_ROLE, emergencyPauser);
        _grantRole(UNPAUSER_ROLE, governance);

        for (uint256 i; i < initialValidators.length; ++i) {
            address validator = initialValidators[i];
            if (validator == address(0) || validator.code.length != 0) {
                revert InvalidValidator(validator);
            }
            if (validators[validator]) revert DuplicateValidator(validator);
            validators[validator] = true;
            ++validatorCount;
            emit ValidatorConfigured(validator, true, validatorCount);
        }
        signatureThreshold = initialThreshold;
        emit SignatureThresholdChanged(0, initialThreshold);
    }

    /// @notice Configure the exact remote endpoint accepted for a chain.
    /// @dev Governance should be the dual-chamber Timelock; peer changes are security-critical.
    function configureRoute(
        uint256 remoteChainId,
        address remoteBridge,
        uint128 maxTransfer,
        uint128 dailyLimit,
        bool enabled
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (
            remoteChainId == 0 ||
            remoteChainId == block.chainid ||
            remoteBridge == address(0) ||
            remoteBridge.code.length == 0
        ) revert InvalidRoute(remoteChainId);
        if (maxTransfer == 0 || dailyLimit < maxTransfer) revert InvalidRouteLimits();
        routes[remoteChainId] = Route({
            peer: remoteBridge,
            maxTransfer: maxTransfer,
            dailyLimit: dailyLimit,
            enabled: enabled
        });
        emit RouteConfigured(remoteChainId, remoteBridge, maxTransfer, dailyLimit, enabled);
    }

    function setValidator(address validator, bool enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (validator == address(0) || validator.code.length != 0) revert InvalidValidator(validator);
        if (validators[validator] == enabled) {
            if (enabled) revert DuplicateValidator(validator);
            revert UnknownValidator(validator);
        }

        if (enabled) {
            if (validatorCount >= MAX_VALIDATORS) revert InvalidThreshold(validatorCount, MAX_VALIDATORS);
            validators[validator] = true;
            ++validatorCount;
        } else {
            if (validatorCount - 1 < signatureThreshold) {
                revert InvalidThreshold(signatureThreshold, validatorCount - 1);
            }
            validators[validator] = false;
            --validatorCount;
        }
        emit ValidatorConfigured(validator, enabled, validatorCount);
    }

    function setSignatureThreshold(uint8 newThreshold) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newThreshold < MIN_VALIDATORS || newThreshold > validatorCount) {
            revert InvalidThreshold(newThreshold, validatorCount);
        }
        uint8 previous = signatureThreshold;
        signatureThreshold = newThreshold;
        emit SignatureThresholdChanged(previous, newThreshold);
    }

    function pauseBridge() external onlyRole(PAUSER_ROLE) {
        _pause();
        emit BridgePaused(msg.sender);
    }

    function unpauseBridge() external onlyRole(UNPAUSER_ROLE) {
        _unpause();
        emit BridgeUnpaused(msg.sender);
    }

    /// @notice Lock canonical TOMAN and emit a message for minting its wrapped representation.
    function lockTo(uint256 destinationChainId, address recipient, uint256 amount)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 messageId_)
    {
        if (!canonicalMode) revert InvalidMode();
        if (recipient == address(0) || amount == 0) revert InvalidAmount();

        Route storage route = _activeRoute(destinationChainId);
        _checkTransferLimit(destinationChainId, route, amount);
        _consumeDailyLimit(destinationChainId, amount);
        _pullExact(msg.sender, amount);
        totalLocked += amount;

        BridgeMessage memory message = _newOutboundMessage(
            LOCK_AND_MINT,
            destinationChainId,
            route.peer,
            msg.sender,
            recipient,
            amount
        );
        messageId_ = messageId(message);
        _emitMessage(messageId_, message);
    }

    /// @notice Burn wrapped TOMAN and emit a message to release the canonical locked TOMAN.
    function burnToOrigin(address recipient, uint256 amount)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 messageId_)
    {
        if (canonicalMode) revert InvalidMode();
        if (recipient == address(0) || amount == 0) revert InvalidAmount();

        Route storage route = _activeRoute(originChainId);
        _checkTransferLimit(originChainId, route, amount);
        _consumeDailyLimit(originChainId, amount);
        _pullExact(msg.sender, amount);
        ITomanWrappedBridgeToken(address(asset)).burn(amount);

        BridgeMessage memory message = _newOutboundMessage(
            BURN_AND_RELEASE,
            originChainId,
            route.peer,
            msg.sender,
            recipient,
            amount
        );
        messageId_ = messageId(message);
        _emitMessage(messageId_, message);
    }

    /// @notice Mint wrapped TOMAN after a quorum has attested to a canonical lock event.
    function completeLock(BridgeMessage calldata message, bytes[] calldata signatures)
        external
        nonReentrant
        whenNotPaused
    {
        if (canonicalMode) revert InvalidMode();
        if (message.action != LOCK_AND_MINT) revert WrongMessageAction(message.action);
        if (
            message.originChainId != originChainId ||
            message.sourceChainId != originChainId ||
            message.destinationChainId != block.chainid ||
            message.destinationBridge != address(this)
        ) revert WrongMessageRoute();

        Route storage route = _activeRoute(message.sourceChainId);
        if (route.peer != message.sourceBridge) revert WrongMessageRoute();
        _validateMessage(message, route);
        bytes32 id = messageId(message);
        bytes32 nonceKey = _nonceKey(message);
        if (processedMessages[id]) revert MessageAlreadyProcessed(id);
        if (consumedNonces[nonceKey]) revert MessageNonceAlreadyProcessed(nonceKey);
        _verifySignatures(bridgeMessageDigest(message), signatures);

        processedMessages[id] = true;
        consumedNonces[nonceKey] = true;
        _consumeDailyLimit(message.sourceChainId, message.amount);
        ITomanWrappedBridgeToken(address(asset)).mint(message.recipient, message.amount);
        emit BridgeMessageExecuted(
            id,
            message.action,
            message.sourceChainId,
            message.recipient,
            message.amount,
            uint8(signatures.length)
        );
    }

    /// @notice Release canonical TOMAN after a quorum has attested to a wrapped-token burn.
    function completeBurn(BridgeMessage calldata message, bytes[] calldata signatures)
        external
        nonReentrant
        whenNotPaused
    {
        if (!canonicalMode) revert InvalidMode();
        if (message.action != BURN_AND_RELEASE) revert WrongMessageAction(message.action);
        if (
            message.originChainId != originChainId ||
            message.sourceChainId == originChainId ||
            message.destinationChainId != originChainId ||
            message.destinationBridge != address(this)
        ) revert WrongMessageRoute();

        Route storage route = _activeRoute(message.sourceChainId);
        if (route.peer != message.sourceBridge) revert WrongMessageRoute();
        _validateMessage(message, route);
        bytes32 id = messageId(message);
        bytes32 nonceKey = _nonceKey(message);
        if (processedMessages[id]) revert MessageAlreadyProcessed(id);
        if (consumedNonces[nonceKey]) revert MessageNonceAlreadyProcessed(nonceKey);
        if (message.amount > totalLocked) {
            revert InsufficientLockedBalance(message.amount, totalLocked);
        }
        _verifySignatures(bridgeMessageDigest(message), signatures);

        processedMessages[id] = true;
        consumedNonces[nonceKey] = true;
        _consumeDailyLimit(message.sourceChainId, message.amount);
        totalLocked -= message.amount;
        uint256 beforeBalance = asset.balanceOf(message.recipient);
        asset.safeTransfer(message.recipient, message.amount);
        uint256 received = asset.balanceOf(message.recipient) - beforeBalance;
        if (received != message.amount) revert InexactTokenTransfer(message.amount, received);

        emit BridgeMessageExecuted(
            id,
            message.action,
            message.sourceChainId,
            message.recipient,
            message.amount,
            uint8(signatures.length)
        );
    }

    /// @notice EIP-712 digest validators must sign on this destination endpoint.
    function bridgeMessageDigest(BridgeMessage calldata message) public view returns (bytes32) {
        return _hashTypedDataV4(_messageStructHash(message));
    }

    function messageId(BridgeMessage memory message) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                MESSAGE_TYPEHASH,
                message.action,
                message.originChainId,
                message.sourceChainId,
                message.destinationChainId,
                message.sourceBridge,
                message.destinationBridge,
                message.sender,
                message.recipient,
                message.amount,
                message.nonce,
                message.validUntil
            )
        );
    }

    function _newOutboundMessage(
        uint8 action,
        uint256 destinationChainId,
        address destinationBridge,
        address sender,
        address recipient,
        uint256 amount
    ) internal returns (BridgeMessage memory message) {
        uint256 nonce = ++outboundNonce[destinationChainId];
        message = BridgeMessage({
            action: action,
            originChainId: originChainId,
            sourceChainId: block.chainid,
            destinationChainId: destinationChainId,
            sourceBridge: address(this),
            destinationBridge: destinationBridge,
            sender: sender,
            recipient: recipient,
            amount: amount,
            nonce: nonce,
            validUntil: uint64(block.timestamp + MESSAGE_TTL)
        });
    }

    function _emitMessage(bytes32 id, BridgeMessage memory message) internal {
        emit BridgeMessageSent(
            id,
            message.action,
            message.destinationChainId,
            message.destinationBridge,
            message.sender,
            message.recipient,
            message.amount,
            message.nonce,
            message.validUntil
        );
    }

    function _activeRoute(uint256 chainId) internal view returns (Route storage route) {
        route = routes[chainId];
        if (!route.enabled || route.peer == address(0)) revert InvalidRoute(chainId);
    }

    function _checkTransferLimit(uint256 chainId, Route storage route, uint256 amount) internal view {
        if (amount > route.maxTransfer) {
            revert AmountAboveRouteLimit(amount, route.maxTransfer);
        }
        uint256 day = block.timestamp / 1 days;
        uint256 spent = spentPerDay[chainId][day];
        uint256 remaining = spent >= route.dailyLimit ? 0 : uint256(route.dailyLimit) - spent;
        if (amount > remaining) revert DailyLimitExceeded(chainId, amount, remaining);
    }

    function _consumeDailyLimit(uint256 chainId, uint256 amount) internal {
        spentPerDay[chainId][block.timestamp / 1 days] += amount;
    }

    function _pullExact(address from, uint256 amount) internal {
        uint256 beforeBalance = asset.balanceOf(address(this));
        asset.safeTransferFrom(from, address(this), amount);
        uint256 received = asset.balanceOf(address(this)) - beforeBalance;
        if (received != amount) revert InexactTokenTransfer(amount, received);
    }

    function _validateMessage(BridgeMessage calldata message, Route storage route) internal view {
        if (
            message.sender == address(0) ||
            message.recipient == address(0) ||
            message.amount == 0 ||
            message.nonce == 0
        ) revert InvalidMessage();
        if (message.validUntil < block.timestamp) revert MessageExpired(message.validUntil);
        if (message.validUntil > block.timestamp + MESSAGE_TTL) revert InvalidMessage();
        if (message.amount > route.maxTransfer) {
            revert AmountAboveRouteLimit(message.amount, route.maxTransfer);
        }
        uint256 day = block.timestamp / 1 days;
        uint256 spent = spentPerDay[message.sourceChainId][day];
        uint256 remaining = spent >= route.dailyLimit ? 0 : uint256(route.dailyLimit) - spent;
        if (message.amount > remaining) {
            revert DailyLimitExceeded(message.sourceChainId, message.amount, remaining);
        }
    }

    function _nonceKey(BridgeMessage calldata message) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                message.sourceChainId,
                message.destinationChainId,
                message.sourceBridge,
                message.destinationBridge,
                message.nonce
            )
        );
    }

    function _messageStructHash(BridgeMessage calldata message) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                MESSAGE_TYPEHASH,
                message.action,
                message.originChainId,
                message.sourceChainId,
                message.destinationChainId,
                message.sourceBridge,
                message.destinationBridge,
                message.sender,
                message.recipient,
                message.amount,
                message.nonce,
                message.validUntil
            )
        );
    }

    function _verifySignatures(bytes32 digest, bytes[] calldata signatures) internal view {
        if (signatures.length < signatureThreshold) {
            revert InsufficientSignatures(signatures.length, signatureThreshold);
        }
        if (signatures.length > MAX_VALIDATORS) revert TooManySignatures(signatures.length);

        address previousSigner;
        for (uint256 i; i < signatures.length; ++i) {
            address signer = ECDSA.recover(digest, signatures[i]);
            if (signer <= previousSigner) revert SignersNotStrictlyAscending();
            if (!validators[signer]) revert UnauthorizedValidator(signer);
            previousSigner = signer;
        }
    }
}
