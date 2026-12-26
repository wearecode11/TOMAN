// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Pausable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Pausable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";

/// @title Iranian Toman (TOMAN)
/// @notice ERC-20 settlement token. Its one-time configured IssuanceController is the only minter.
contract TomanToken is
    ERC20,
    ERC20Burnable,
    ERC20Pausable,
    AccessControl,
    ERC20Permit,
    ERC20Votes
{
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 public constant UNPAUSER_ROLE = keccak256("UNPAUSER_ROLE");
    bytes32 public constant ACCOUNT_FREEZER_ROLE = keccak256("ACCOUNT_FREEZER_ROLE");
    bytes32 public constant FROZEN_REFUND_ROLE = keccak256("FROZEN_REFUND_ROLE");

    uint64 public constant MAX_EMERGENCY_FREEZE_DURATION = 72 hours;
    uint64 public constant MAX_GLOBAL_PAUSE_DURATION = 72 hours;

    address public issuanceController;
    uint64 public globalPauseExpiresAt;

    mapping(address account => uint64 frozenUntil) public emergencyFrozenUntil;
    mapping(address account => bool frozen) public governanceFrozen;
    mapping(address account => bytes32 reasonHash) public freezeReasonHash;
    mapping(address account => uint64 nonce) public freezeAppealNonce;
    mapping(address account => uint64 nonce) public resolvedFreezeAppealNonce;

    error ZeroAddress();
    error IssuanceControllerAlreadySet();
    error UnauthorizedMinter();
    error InvalidFreeze();
    error AccountNotEmergencyFrozen(address account);
    error PendingFreezeAppeal(address account);
    error InvalidFreezeAppeal(address account, uint64 appealId);
    error InvalidReasonHash();
    error AccountFrozen(address account);

    event IssuanceControllerConfigured(address indexed controller);
    event GlobalPauseExpirySet(uint64 indexed expiresAt);
    event EmergencyAccountFrozen(
        address indexed account,
        bytes32 indexed reasonHash,
        uint64 frozenUntil,
        address indexed authority
    );
    event EmergencyAccountUnfrozen(
        address indexed account,
        bytes32 indexed reasonHash,
        address indexed authority
    );
    event GovernanceFreezeChanged(
        address indexed account,
        bool frozen,
        bytes32 indexed reasonHash,
        address authority
    );
    event FreezeAppealFiled(address indexed account, uint64 indexed appealId, bytes32 evidenceHash);
    event FreezeAppealResolved(
        address indexed account,
        uint64 indexed appealId,
        bool released,
        bytes32 indexed decisionHash,
        bool stillFrozen
    );

    constructor(address admin, address pauser, address unpauser)
        ERC20("Iranian Toman", "TOMAN")
        ERC20Permit("Iranian Toman")
    {
        if (admin == address(0) || pauser == address(0) || unpauser == address(0)) {
            revert ZeroAddress();
        }

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, pauser);
        _grantRole(UNPAUSER_ROLE, unpauser);
    }

    /// @notice Permanently binds mint authority to one IssuanceController.
    function setIssuanceController(address controller) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (controller == address(0)) revert ZeroAddress();
        if (issuanceController != address(0)) revert IssuanceControllerAlreadySet();

        issuanceController = controller;
        emit IssuanceControllerConfigured(controller);
    }

    function mint(address to, uint256 amount) external {
        if (msg.sender != issuanceController || issuanceController == address(0)) {
            revert UnauthorizedMinter();
        }
        _mint(to, amount);
    }

    /// @notice Starts a bounded global pause. It expires after 72 hours unless a fresh 3-of-5 council
    ///         action (or delayed Timelock recovery action) renews it.
    function pause() external onlyRole(PAUSER_ROLE) {
        _clearExpiredPause();
        _pause();
        globalPauseExpiresAt = uint64(block.timestamp + MAX_GLOBAL_PAUSE_DURATION);
        emit GlobalPauseExpirySet(globalPauseExpiresAt);
    }

    function unpause() external onlyRole(UNPAUSER_ROLE) {
        _clearExpiredPause();
        if (!paused()) return;
        globalPauseExpiresAt = 0;
        _unpause();
    }

    /// @notice Effective pause state, including automatic expiry before the next token update.
    function isEffectivelyPaused() external view returns (bool) {
        return paused() && block.timestamp < globalPauseExpiresAt;
    }

    function _clearExpiredPause() internal {
        if (paused() && globalPauseExpiresAt != 0 && block.timestamp >= globalPauseExpiresAt) {
            globalPauseExpiresAt = 0;
            _unpause();
        }
    }

    /// @notice Temporarily freezes an account under the 3-of-5 Emergency Council.
    /// @dev Emergency freezes are capped at 72 hours. Longer restrictions require dual-chamber governance.
    function emergencyFreezeAccount(address account, bytes32 reasonHash, uint64 freezeUntil)
        external
        onlyRole(ACCOUNT_FREEZER_ROLE)
    {
        if (account == address(0) || reasonHash == bytes32(0)) revert InvalidFreeze();
        if (
            freezeUntil <= block.timestamp ||
            freezeUntil > block.timestamp + MAX_EMERGENCY_FREEZE_DURATION ||
            emergencyFrozenUntil[account] > block.timestamp ||
            governanceFrozen[account]
        ) revert InvalidFreeze();

        emergencyFrozenUntil[account] = freezeUntil;
        freezeReasonHash[account] = reasonHash;
        emit EmergencyAccountFrozen(account, reasonHash, freezeUntil, msg.sender);
    }

    function emergencyUnfreezeAccount(address account, bytes32 reasonHash)
        external
        onlyRole(ACCOUNT_FREEZER_ROLE)
    {
        if (account == address(0) || reasonHash == bytes32(0)) revert InvalidFreeze();
        if (emergencyFrozenUntil[account] == 0) revert AccountNotEmergencyFrozen(account);

        emergencyFrozenUntil[account] = 0;
        emit EmergencyAccountUnfrozen(account, reasonHash, msg.sender);
    }

    /// @notice Long-term account restrictions can be imposed or removed only through the governance timelock.
    function setGovernanceFrozen(address account, bool frozen, bytes32 reasonHash)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        if (account == address(0) || reasonHash == bytes32(0)) revert InvalidFreeze();
        governanceFrozen[account] = frozen;
        emit GovernanceFreezeChanged(account, frozen, reasonHash, msg.sender);
    }

    /// @notice A temporarily frozen account can submit an on-chain appeal evidence commitment.
    /// @dev Actual evidence must be shared off-chain through a lawful, privacy-protected review process.
    function fileFreezeAppeal(bytes32 evidenceHash) external returns (uint64 appealId) {
        if (!isEmergencyFrozen(msg.sender)) revert AccountNotEmergencyFrozen(msg.sender);
        if (evidenceHash == bytes32(0)) revert InvalidReasonHash();
        if (freezeAppealNonce[msg.sender] != resolvedFreezeAppealNonce[msg.sender]) {
            revert PendingFreezeAppeal(msg.sender);
        }

        appealId = freezeAppealNonce[msg.sender] + 1;
        freezeAppealNonce[msg.sender] = appealId;
        emit FreezeAppealFiled(msg.sender, appealId, evidenceHash);
    }

    /// @notice Called only by the 3-of-5 Emergency Council after a signed appeal decision.
    /// @dev This cannot override a governance freeze; only a later governance action can do that.
    function resolveFreezeAppeal(
        address account,
        uint64 appealId,
        bool release,
        bytes32 decisionHash
    ) external onlyRole(ACCOUNT_FREEZER_ROLE) {
        if (
            account == address(0) ||
            appealId == 0 ||
            appealId != freezeAppealNonce[account] ||
            appealId <= resolvedFreezeAppealNonce[account] ||
            decisionHash == bytes32(0)
        ) revert InvalidFreezeAppeal(account, appealId);

        resolvedFreezeAppealNonce[account] = appealId;
        if (release) emergencyFrozenUntil[account] = 0;

        emit FreezeAppealResolved(
            account,
            appealId,
            release,
            decisionHash,
            isAccountFrozen(account)
        );
    }

    function isEmergencyFrozen(address account) public view returns (bool) {
        return emergencyFrozenUntil[account] > block.timestamp;
    }

    function isAccountFrozen(address account) public view returns (bool) {
        return governanceFrozen[account] || isEmergencyFrozen(account);
    }

    function _update(address from, address to, uint256 value)
        internal
        override(ERC20, ERC20Pausable, ERC20Votes)
    {
        _clearExpiredPause();
        if (from != address(0) && isAccountFrozen(from)) revert AccountFrozen(from);
        // Only the redemption contract may return an already-escrowed refund to a frozen requester.
        if (
            to != address(0) &&
            isAccountFrozen(to) &&
            !hasRole(FROZEN_REFUND_ROLE, msg.sender)
        ) revert AccountFrozen(to);
        super._update(from, to, value);
    }

    function nonces(address owner)
        public
        view
        override(ERC20Permit, Nonces)
        returns (uint256)
    {
        return super.nonces(owner);
    }
}
