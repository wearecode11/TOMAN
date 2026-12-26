// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TradeEscrow} from "./TradeEscrow.sol";

/// @title TOMAN TradeFactory
/// @notice Creates immutable-version, isolated TOMAN-only escrow clones for public commerce.
contract TradeFactory is AccessControl, EIP712, Pausable {
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 public constant UNPAUSER_ROLE = keccak256("UNPAUSER_ROLE");

    uint256 public constant MAX_MILESTONES = 32;
    uint256 public constant MAX_DELIVERY_REVIEWERS = 5;
    uint64 public constant MIN_TRADE_WINDOW = 24 hours;

    bytes32 public constant TRADE_AGREEMENT_TYPEHASH = keccak256(
        "TradeAgreement(uint256 tradeId,address buyer,address seller,address arbitrator,address deliveryAttestor,uint128 totalAmount,uint64 fundingDeadline,uint64 refundAfter,bytes32 agreementHash,bytes32 milestoneAmountsHash,bytes32 deliveryReviewersHash,uint8 deliveryReviewQuorum,uint64 signatureDeadline)"
    );

    struct TradeTerms {
        address seller;
        address arbitrator;
        address deliveryAttestor;
        uint128 totalAmount;
        uint64 fundingDeadline;
        uint64 refundAfter;
        bytes32 agreementHash;
        uint128[] milestoneAmounts;
        address[] deliveryReviewers;
        uint8 deliveryReviewQuorum;
        uint64 signatureDeadline;
    }

    IERC20 public immutable tomanToken;
    address public immutable escrowImplementation;
    uint256 public nextTradeId = 1;
    mapping(uint256 tradeId => address escrow) public tradeEscrow;

    error ZeroAddress();
    error InvalidTradeTerms();
    error InvalidMilestoneAmounts();
    error InvalidSellerSignature();
    error SellerSignatureExpired(uint64 deadline);
    error TradeAlreadyCreated(uint256 tradeId);

    event TradeCreated(
        uint256 indexed tradeId,
        address indexed escrow,
        address indexed buyer,
        address seller,
        address arbitrator,
        address deliveryAttestor,
        uint128 totalAmount,
        uint64 fundingDeadline,
        uint64 refundAfter,
        bytes32 agreementHash,
        bytes32 agreementDigest
    );
    event TradeDeliveryReviewersConfigured(
        uint256 indexed tradeId,
        bytes32 indexed reviewerSetHash,
        uint8 reviewQuorum
    );
    event TradeCreationPaused(address indexed authority);
    event TradeCreationUnpaused(address indexed authority);

    constructor(address admin, address token)
        EIP712("TOMAN Trade Factory", "1")
    {
        if (admin == address(0) || token == address(0)) revert ZeroAddress();
        if (token.code.length == 0) revert InvalidTradeTerms();

        tomanToken = IERC20(token);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(UNPAUSER_ROLE, admin);

        // The implementation pins its initializer to this factory using an immutable address.
        // Each trade is a minimal proxy with independent storage and the same reviewed code version.
        escrowImplementation = address(new TradeEscrow());
    }

    function pauseCreation() external onlyRole(PAUSER_ROLE) {
        _pause();
        emit TradeCreationPaused(msg.sender);
    }

    function unpauseCreation() external onlyRole(UNPAUSER_ROLE) {
        _unpause();
        emit TradeCreationUnpaused(msg.sender);
    }

    /// @notice Returns the EIP-712 digest the seller must sign for a specific buyer and trade ID.
    function tradeAgreementDigest(
        uint256 tradeId,
        address buyer,
        TradeTerms calldata terms
    ) external view returns (bytes32) {
        return _tradeAgreementDigest(tradeId, buyer, terms);
    }

    /// @notice Buyer creates a trade; seller's EIP-712/ERC-1271 signature accepts the exact terms.
    function createTrade(
        TradeTerms calldata terms,
        bytes calldata sellerSignature
    ) external whenNotPaused returns (uint256 tradeId, address escrowAddress) {
        address buyer = msg.sender;
        if (
            buyer == address(0) ||
            terms.seller == address(0) ||
            terms.arbitrator == address(0) ||
            terms.deliveryAttestor == address(0) ||
            terms.seller == buyer ||
            terms.arbitrator == buyer ||
            terms.arbitrator == terms.seller ||
            terms.deliveryAttestor == buyer ||
            terms.deliveryAttestor == terms.seller ||
            terms.deliveryAttestor == terms.arbitrator ||
            terms.deliveryReviewers.length == 0 ||
            terms.deliveryReviewers.length > MAX_DELIVERY_REVIEWERS ||
            terms.deliveryReviewQuorum == 0 ||
            terms.deliveryReviewQuorum > terms.deliveryReviewers.length ||
            terms.totalAmount == 0 ||
            terms.agreementHash == bytes32(0) ||
            terms.fundingDeadline < block.timestamp + MIN_TRADE_WINDOW ||
            terms.signatureDeadline > terms.fundingDeadline ||
            uint256(terms.refundAfter) < uint256(terms.fundingDeadline) + MIN_TRADE_WINDOW
        ) revert InvalidTradeTerms();

        for (uint256 i; i < terms.deliveryReviewers.length; ++i) {
            address reviewer = terms.deliveryReviewers[i];
            if (
                reviewer == address(0) || reviewer == buyer || reviewer == terms.seller ||
                reviewer == terms.arbitrator || reviewer == terms.deliveryAttestor
            ) revert InvalidTradeTerms();
            for (uint256 j; j < i; ++j) {
                if (terms.deliveryReviewers[j] == reviewer) revert InvalidTradeTerms();
            }
        }

        if (terms.signatureDeadline < block.timestamp) {
            revert SellerSignatureExpired(terms.signatureDeadline);
        }

        uint256 milestoneLength = terms.milestoneAmounts.length;
        if (milestoneLength == 0 || milestoneLength > MAX_MILESTONES) {
            revert InvalidMilestoneAmounts();
        }

        uint256 milestoneTotal = 0;
        for (uint256 i; i < milestoneLength; ++i) {
            uint128 amount = terms.milestoneAmounts[i];
            if (amount == 0) revert InvalidMilestoneAmounts();
            milestoneTotal += amount;
        }
        if (milestoneTotal != terms.totalAmount) revert InvalidMilestoneAmounts();

        tradeId = nextTradeId;
        if (tradeEscrow[tradeId] != address(0)) revert TradeAlreadyCreated(tradeId);

        bytes32 agreementDigest = _tradeAgreementDigest(tradeId, buyer, terms);
        if (!SignatureChecker.isValidSignatureNow(terms.seller, agreementDigest, sellerSignature)) {
            revert InvalidSellerSignature();
        }

        nextTradeId = tradeId + 1;
        escrowAddress = Clones.clone(escrowImplementation);
        tradeEscrow[tradeId] = escrowAddress;
        emit TradeCreated(
            tradeId,
            escrowAddress,
            buyer,
            terms.seller,
            terms.arbitrator,
            terms.deliveryAttestor,
            terms.totalAmount,
            terms.fundingDeadline,
            terms.refundAfter,
            terms.agreementHash,
            agreementDigest
        );
        emit TradeDeliveryReviewersConfigured(
            tradeId,
            keccak256(abi.encode(terms.deliveryReviewers)),
            terms.deliveryReviewQuorum
        );

        TradeEscrow.InitializationParams memory initialization = TradeEscrow.InitializationParams({
            token: address(tomanToken),
            tradeId: tradeId,
            buyer: buyer,
            seller: terms.seller,
            arbitrator: terms.arbitrator,
            deliveryAttestor: terms.deliveryAttestor,
            totalAmount: terms.totalAmount,
            fundingDeadline: terms.fundingDeadline,
            refundAfter: terms.refundAfter,
            agreementHash: terms.agreementHash,
            agreementDigest: agreementDigest,
            milestoneAmounts: terms.milestoneAmounts,
            deliveryReviewers: terms.deliveryReviewers,
            deliveryReviewQuorum: terms.deliveryReviewQuorum
        });
        TradeEscrow(escrowAddress).initialize(initialization);


    }

    function _tradeAgreementDigest(
        uint256 tradeId,
        address buyer,
        TradeTerms calldata terms
    ) private view returns (bytes32) {
        bytes32[] memory words = _tradeAgreementWords(tradeId, buyer, terms);
        bytes32 structHash = keccak256(abi.encodePacked(words));
        return _hashTypedDataV4(structHash);
    }

    function _tradeAgreementWords(
        uint256 tradeId,
        address buyer,
        TradeTerms calldata terms
    ) private pure returns (bytes32[] memory words) {
        words = new bytes32[](14);
        words[0] = TRADE_AGREEMENT_TYPEHASH;
        words[1] = bytes32(tradeId);
        words[2] = bytes32(uint256(uint160(buyer)));
        words[3] = bytes32(uint256(uint160(terms.seller)));
        words[4] = bytes32(uint256(uint160(terms.arbitrator)));
        words[5] = bytes32(uint256(uint160(terms.deliveryAttestor)));
        words[6] = bytes32(uint256(terms.totalAmount));
        words[7] = bytes32(uint256(terms.fundingDeadline));
        words[8] = bytes32(uint256(terms.refundAfter));
        words[9] = terms.agreementHash;
        words[10] = keccak256(abi.encode(terms.milestoneAmounts));
        words[11] = keccak256(abi.encode(terms.deliveryReviewers));
        words[12] = bytes32(uint256(terms.deliveryReviewQuorum));
        words[13] = bytes32(uint256(terms.signatureDeadline));
    }
}
