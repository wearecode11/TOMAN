// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {TomanToken} from "../src/TomanToken.sol";
import {TomanEmergencyCouncil} from "../src/TomanEmergencyCouncil.sol";

contract TomanEmergencyCouncilTest is Test {
    uint256 internal constant SIGNER_KEY_1 = 0xA11CE;
    uint256 internal constant SIGNER_KEY_2 = 0xB0B;
    uint256 internal constant SIGNER_KEY_3 = 0xCAFE;
    uint256 internal constant SIGNER_KEY_4 = 0xD00D;
    uint256 internal constant SIGNER_KEY_5 = 0xE11E;

    TomanToken internal token;
    TomanEmergencyCouncil internal council;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal relayer = makeAddr("permissionless-relayer");

    function setUp() public {
        address[5] memory signers = [
            vm.addr(SIGNER_KEY_1),
            vm.addr(SIGNER_KEY_2),
            vm.addr(SIGNER_KEY_3),
            vm.addr(SIGNER_KEY_4),
            vm.addr(SIGNER_KEY_5)
        ];

        token = new TomanToken(address(this), address(this), address(this));
        council = new TomanEmergencyCouncil(address(this), address(token), signers);

        token.grantRole(token.PAUSER_ROLE(), address(council));
        token.grantRole(token.UNPAUSER_ROLE(), address(council));
        token.grantRole(token.ACCOUNT_FREEZER_ROLE(), address(council));
        token.revokeRole(token.PAUSER_ROLE(), address(this));
        token.revokeRole(token.UNPAUSER_ROLE(), address(this));

        token.setIssuanceController(address(this));
        token.mint(alice, 100 ether);
    }

    function _threeSignatures(bytes32 digest) internal returns (bytes[] memory signatures) {
        uint256[3] memory keys = [SIGNER_KEY_1, SIGNER_KEY_2, SIGNER_KEY_3];

        // ECDSA signatures must be supplied in strictly ascending recovered-address order.
        for (uint256 i; i < keys.length; ++i) {
            for (uint256 j = i + 1; j < keys.length; ++j) {
                if (vm.addr(keys[j]) < vm.addr(keys[i])) {
                    (keys[i], keys[j]) = (keys[j], keys[i]);
                }
            }
        }

        signatures = new bytes[](3);
        for (uint256 i; i < keys.length; ++i) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[i], digest);
            signatures[i] = abi.encodePacked(r, s, v);
        }
    }

    function _pause() internal {
        bytes32 reasonHash = keccak256("incident:oracle-or-contract-anomaly");
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes[] memory signatures = _threeSignatures(council.pauseDigest(reasonHash, validUntil));
        vm.prank(relayer);
        council.pauseToken(reasonHash, validUntil, signatures);
    }

    function _freeze(address account, uint64 duration) internal {
        bytes32 reasonHash = keccak256("incident:suspicious-wallet-activity");
        uint64 freezeUntil = uint64(block.timestamp + duration);
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes[] memory signatures =
            _threeSignatures(council.freezeDigest(account, reasonHash, freezeUntil, validUntil));
        vm.prank(relayer);
        council.freezeAccount(account, reasonHash, freezeUntil, validUntil, signatures);
    }

    function testContractWalletAddressCannotBeEmergencySigner() public {
        address[5] memory signers = [
            address(token),
            vm.addr(SIGNER_KEY_2),
            vm.addr(SIGNER_KEY_3),
            vm.addr(SIGNER_KEY_4),
            vm.addr(SIGNER_KEY_5)
        ];

        vm.expectRevert(
            abi.encodeWithSelector(TomanEmergencyCouncil.InvalidSigner.selector, address(token))
        );
        new TomanEmergencyCouncil(address(this), address(token), signers);
    }

    function testThreeOfFiveCanPauseAndUnpause() public {
        _pause();
        assertTrue(token.paused());

        bytes32 reasonHash = keccak256("incident-reviewed-and-cleared");
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes[] memory signatures = _threeSignatures(council.unpauseDigest(reasonHash, validUntil));
        vm.prank(relayer);
        council.unpauseToken(reasonHash, validUntil, signatures);

        assertFalse(token.paused());
    }

    function testGlobalPauseAutomaticallyExpiresAndTransfersResume() public {
        _pause();
        assertTrue(token.isEffectivelyPaused());
        assertTrue(token.paused());

        vm.warp(block.timestamp + 72 hours + 1);
        assertFalse(token.isEffectivelyPaused());

        // The first token update clears the expired OpenZeppelin pause flag before processing the transfer.
        vm.prank(alice);
        token.transfer(bob, 1 ether);

        assertFalse(token.paused());
        assertEq(token.balanceOf(bob), 1 ether);
    }

    function testGlobalPauseCanBeRenewedOnlyWithFreshThresholdSignatures() public {
        // Use explicit timestamps to keep vm.warp deterministic under via-IR optimization.
        uint64 firstPauseExpiry = uint64(1 + 72 hours);
        uint64 renewedPauseExpiry = uint64(firstPauseExpiry + 1 + 72 hours);
        vm.warp(1);

        _pause();
        vm.warp(firstPauseExpiry + 1);

        // A fresh action uses the next council nonce and starts a new 72-hour pause window.
        _pause();
        assertTrue(token.isEffectivelyPaused());
        assertEq(token.globalPauseExpiresAt(), renewedPauseExpiry);
        assertEq(council.nonce(), 2);
    }

    function testTwoSignaturesCannotPause() public {
        bytes32 reasonHash = keccak256("incident");
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes32 digest = council.pauseDigest(reasonHash, validUntil);
        uint256[2] memory keys = [SIGNER_KEY_1, SIGNER_KEY_2];
        if (vm.addr(keys[1]) < vm.addr(keys[0])) {
            (keys[0], keys[1]) = (keys[1], keys[0]);
        }
        bytes[] memory signatures = new bytes[](2);
        for (uint256 i; i < 2; ++i) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[i], digest);
            signatures[i] = abi.encodePacked(r, s, v);
        }

        vm.expectRevert(
            abi.encodeWithSelector(TomanEmergencyCouncil.InsufficientSignatures.selector, 2, 3)
        );
        council.pauseToken(reasonHash, validUntil, signatures);
        assertFalse(token.paused());
    }

    function testExpiredSignatureCannotPause() public {
        bytes32 reasonHash = keccak256("incident");
        uint64 validUntil = uint64(block.timestamp - 1);
        bytes[] memory signatures = _threeSignatures(council.pauseDigest(reasonHash, validUntil));

        vm.expectRevert(
            abi.encodeWithSelector(TomanEmergencyCouncil.InvalidValidityWindow.selector, validUntil)
        );
        council.pauseToken(reasonHash, validUntil, signatures);
        assertFalse(token.paused());
    }

    function testAccountFreezeBlocksOutgoingAndIncomingTransfers() public {
        _freeze(alice, 24 hours);
        assertTrue(token.isAccountFrozen(alice));

        vm.expectRevert(abi.encodeWithSelector(TomanToken.AccountFrozen.selector, alice));
        vm.prank(alice);
        token.transfer(bob, 1 ether);

        vm.expectRevert(abi.encodeWithSelector(TomanToken.AccountFrozen.selector, alice));
        token.transfer(alice, 1 ether);
    }

    function testRedemptionRefundMayReturnEscrowToFrozenRequester() public {
        _freeze(alice, 24 hours);
        token.grantRole(token.FROZEN_REFUND_ROLE(), address(this));
        token.mint(address(this), 10 ether);

        // Models the only exception: the redemption contract returns its already-held escrow.
        token.transfer(alice, 5 ether);

        assertEq(token.balanceOf(alice), 105 ether);
        assertTrue(token.isAccountFrozen(alice));
    }

    function testEmergencyFreezeAutomaticallyExpiresAfterSeventyTwoHours() public {
        _freeze(alice, 72 hours);
        assertTrue(token.isAccountFrozen(alice));

        vm.warp(block.timestamp + 72 hours + 1);
        assertFalse(token.isAccountFrozen(alice));

        vm.prank(alice);
        token.transfer(bob, 1 ether);
        assertEq(token.balanceOf(bob), 1 ether);
    }

    function testEmergencyFreezeCannotExceedSeventyTwoHours() public {
        bytes32 reasonHash = keccak256("incident");
        uint64 freezeUntil = uint64(block.timestamp + 72 hours + 1);
        uint64 validUntil = uint64(block.timestamp + 30 minutes);

        vm.expectRevert(
            abi.encodeWithSelector(TomanEmergencyCouncil.InvalidFreezeWindow.selector, freezeUntil)
        );
        council.freezeAccount(alice, reasonHash, freezeUntil, validUntil, new bytes[](0));
    }

    function testThreeOfFiveCanUnfreezeBeforeFreezeExpiry() public {
        _freeze(alice, 48 hours);
        bytes32 reasonHash = keccak256("review:freeze-not-required");
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes[] memory signatures =
            _threeSignatures(council.unfreezeDigest(alice, reasonHash, validUntil));

        vm.prank(relayer);
        council.unfreezeAccount(alice, reasonHash, validUntil, signatures);

        assertFalse(token.isAccountFrozen(alice));
    }

    function testEmergencyActionSignatureCannotBeReplayed() public {
        bytes32 reasonHash = keccak256("incident");
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes[] memory signatures = _threeSignatures(council.pauseDigest(reasonHash, validUntil));

        council.pauseToken(reasonHash, validUntil, signatures);
        assertEq(council.nonce(), 1);

        vm.expectRevert();
        council.pauseToken(reasonHash, validUntil, signatures);
        assertEq(council.nonce(), 1);
    }

    function testAcceptedAppealReleasesEmergencyFreeze() public {
        _freeze(alice, 48 hours);

        vm.prank(alice);
        uint64 appealId = token.fileFreezeAppeal(keccak256("encrypted-evidence-commitment"));
        assertEq(appealId, 1);

        bytes32 decisionHash = keccak256("review:freeze-not-justified");
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes[] memory signatures = _threeSignatures(
            council.appealResolutionDigest(alice, appealId, true, decisionHash, validUntil)
        );

        vm.prank(relayer);
        council.resolveAppeal(alice, appealId, true, decisionHash, validUntil, signatures);

        assertFalse(token.isAccountFrozen(alice));
        assertEq(token.resolvedFreezeAppealNonce(alice), appealId);
    }

    function testRejectedAppealKeepsEmergencyFreezeUntilExpiry() public {
        _freeze(alice, 48 hours);
        vm.prank(alice);
        uint64 appealId = token.fileFreezeAppeal(keccak256("appeal-evidence"));
        bytes32 decisionHash = keccak256("review:freeze-upheld");
        uint64 validUntil = uint64(block.timestamp + 30 minutes);
        bytes[] memory signatures = _threeSignatures(
            council.appealResolutionDigest(alice, appealId, false, decisionHash, validUntil)
        );

        council.resolveAppeal(alice, appealId, false, decisionHash, validUntil, signatures);
        assertTrue(token.isAccountFrozen(alice));
        assertEq(token.resolvedFreezeAppealNonce(alice), appealId);
    }

    function testOrdinaryTransfersNeedNoEmergencyCouncilSignatures() public {
        vm.prank(alice);
        token.transfer(bob, 5 ether);
        assertEq(token.balanceOf(bob), 5 ether);
        assertEq(council.nonce(), 0);
    }

    function testEmergencyCouncilCannotCreateLongTermGovernanceFreeze() public {
        vm.expectRevert();
        vm.prank(address(council));
        token.setGovernanceFrozen(alice, true, keccak256("long-term-freeze"));

        token.setGovernanceFrozen(alice, true, keccak256("approved-governance-action"));
        assertTrue(token.isAccountFrozen(alice));
        vm.expectRevert(abi.encodeWithSelector(TomanToken.AccountFrozen.selector, alice));
        vm.prank(alice);
        token.transfer(bob, 1 ether);
    }

    function testEmergencyCouncilCannotMintOrAdministerToken() public {
        vm.expectRevert(TomanToken.UnauthorizedMinter.selector);
        vm.prank(address(council));
        token.mint(bob, 1 ether);

        bytes32 pauserRole = token.PAUSER_ROLE();
        vm.expectRevert();
        vm.prank(address(council));
        token.grantRole(pauserRole, relayer);
    }
}
