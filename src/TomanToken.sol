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

    address public issuanceController;

    error ZeroAddress();
    error IssuanceControllerAlreadySet();
    error UnauthorizedMinter();

    event IssuanceControllerConfigured(address indexed controller);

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

    /// @notice Permanently binds mint authority to one IssuanceController contract.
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

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(UNPAUSER_ROLE) {
        _unpause();
    }

    function _update(address from, address to, uint256 value)
        internal
        override(ERC20, ERC20Pausable, ERC20Votes)
    {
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
