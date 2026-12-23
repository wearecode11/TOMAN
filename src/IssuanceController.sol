// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

interface ITomanMintable {
    function mint(address to, uint256 amount) external;
}

interface IAvailableBacking {
    function availableBacking() external view returns (uint256);
}

/// @title IssuanceController
/// @notice Mints TOMAN only against unused, attested reserve capacity.
contract IssuanceController is AccessControl {
    bytes32 public constant ISSUER_ROLE = keccak256("ISSUER_ROLE");

    ITomanMintable public immutable token;
    IAvailableBacking public immutable reserves;
    mapping(bytes32 issuanceId => bool used) public processedIssuances;

    error ZeroAddress();
    error ZeroAmount();
    error InvalidIssuanceId();
    error DuplicateIssuance(bytes32 issuanceId);
    error InsufficientAvailableBacking(uint256 requested, uint256 available);

    event TOMANIssued(
        bytes32 indexed issuanceId,
        address indexed recipient,
        uint256 amount,
        address indexed issuer
    );

    constructor(address admin, address tokenAddress, address reserveRegistry, address initialIssuer) {
        if (
            admin == address(0) || tokenAddress == address(0) || reserveRegistry == address(0)
                || initialIssuer == address(0)
        ) revert ZeroAddress();

        token = ITomanMintable(tokenAddress);
        reserves = IAvailableBacking(reserveRegistry);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ISSUER_ROLE, initialIssuer);
    }

    function issue(bytes32 issuanceId, address recipient, uint256 amount)
        external
        onlyRole(ISSUER_ROLE)
    {
        if (issuanceId == bytes32(0) || recipient == address(0)) revert InvalidIssuanceId();
        if (amount == 0) revert ZeroAmount();
        if (processedIssuances[issuanceId]) revert DuplicateIssuance(issuanceId);

        uint256 available = reserves.availableBacking();
        if (amount > available) revert InsufficientAvailableBacking(amount, available);

        processedIssuances[issuanceId] = true;
        token.mint(recipient, amount);

        emit TOMANIssued(issuanceId, recipient, amount, msg.sender);
    }
}
