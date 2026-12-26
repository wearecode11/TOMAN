// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {ReserveAttestationController} from "../src/ReserveAttestationController.sol";

contract MockReserveBalanceSink {
    bytes32 public lastReportId;
    bytes32 public lastAssetId;
    uint256 public lastVerifiedQuantity;
    bytes32 public lastEvidenceHash;
    uint64 public lastObservedAt;
    uint256 public callCount;

    function reconcileAssetBalanceAt(
        bytes32 reportId,
        bytes32 assetId,
        uint256 verifiedQuantity,
        bytes32 evidenceHash,
        uint64 observedAt
    ) external {
        lastReportId = reportId;
        lastAssetId = assetId;
        lastVerifiedQuantity = verifiedQuantity;
        lastEvidenceHash = evidenceHash;
        lastObservedAt = observedAt;
        ++callCount;
    }
}

contract ReserveAttestationControllerTest is Test {
    uint256 internal constant KEY_1 = 0xA11CE;
    uint256 internal constant KEY_2 = 0xB0B;
    uint256 internal constant KEY_3 = 0xCAFE;
    uint256 internal constant KEY_4 = 0xD00D;
    uint256 internal constant KEY_5 = 0xF00D;

    bytes32 internal constant ASSET_ID = keccak256("IRR");
    bytes32 internal constant REPORT_ID = keccak256("reserve-report-1");
    bytes32 internal constant EVIDENCE_HASH = keccak256("encrypted-evidence");

    MockReserveBalanceSink internal sink;
    ReserveAttestationController internal controller;
    address[] internal configuredSigners;

    function setUp() public {
        vm.warp(1_700_000_000);
        sink = new MockReserveBalanceSink();

        uint256[] memory keys = _keys();
        configuredSigners = new address[](keys.length);
        for (uint256 i; i < keys.length; ++i) {
            configuredSigners[i] = vm.addr(keys[i]);
        }

        controller = new ReserveAttestationController(
            address(this),
            address(sink),
            configuredSigners,
            3
        );
    }

    function testThreeOfFiveSnapshotPersistsExactSignedObservation() public {
        uint64 observedAt = uint64(block.timestamp - 120);
        uint64 validUntil = uint64(block.timestamp + 15 minutes);
        uint256 quantity = 12_345_678;
        bytes32 digest = controller.digest(
            REPORT_ID,
            ASSET_ID,
            quantity,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1
        );
        bytes[] memory signatures = _signatures(digest, 3, false);

        controller.attestBalance(
            REPORT_ID,
            ASSET_ID,
            quantity,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1,
            signatures
        );

        assertEq(controller.lastNonce(ASSET_ID), 1);
        assertTrue(controller.usedReportIds(REPORT_ID));
        assertEq(controller.signerCount(), 5);
        assertEq(controller.signatureThreshold(), 3);
        assertEq(sink.callCount(), 1);
        assertEq(sink.lastReportId(), REPORT_ID);
        assertEq(sink.lastAssetId(), ASSET_ID);
        assertEq(sink.lastVerifiedQuantity(), quantity);
        assertEq(sink.lastEvidenceHash(), EVIDENCE_HASH);
        assertEq(sink.lastObservedAt(), observedAt);
    }

    function testTwoSignaturesCannotReachReserveQuorum() public {
        uint64 observedAt = uint64(block.timestamp - 60);
        uint64 validUntil = uint64(block.timestamp + 10 minutes);
        bytes32 digest = controller.digest(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1
        );
        bytes[] memory signatures = _signatures(digest, 2, false);

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveAttestationController.InsufficientSignatures.selector,
                2,
                3
            )
        );
        controller.attestBalance(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1,
            signatures
        );
    }

    function testSignaturesMustBeStrictlyAscendingBySignerAddress() public {
        uint64 observedAt = uint64(block.timestamp - 60);
        uint64 validUntil = uint64(block.timestamp + 10 minutes);
        bytes32 digest = controller.digest(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1
        );
        bytes[] memory signatures = _signatures(digest, 3, true);

        vm.expectRevert(ReserveAttestationController.SignersNotStrictlyAscending.selector);
        controller.attestBalance(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1,
            signatures
        );
    }

    function testPerAssetNonceCannotBeReplayedWithANewReportId() public {
        uint64 observedAt = uint64(block.timestamp - 30);
        uint64 validUntil = uint64(block.timestamp + 10 minutes);
        bytes32 firstDigest = controller.digest(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1
        );
        controller.attestBalance(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1,
            _signatures(firstDigest, 3, false)
        );

        bytes32 secondReportId = keccak256("reserve-report-2");
        bytes32 secondDigest = controller.digest(
            secondReportId,
            ASSET_ID,
            200,
            keccak256("second-evidence"),
            observedAt,
            validUntil,
            1
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveAttestationController.InvalidAttestationNonce.selector,
                ASSET_ID,
                1,
                2
            )
        );
        controller.attestBalance(
            secondReportId,
            ASSET_ID,
            200,
            keccak256("second-evidence"),
            observedAt,
            validUntil,
            1,
            _signatures(secondDigest, 3, false)
        );
    }

    function testAttestationLifetimeCannotExceedOneHour() public {
        uint64 observedAt = uint64(block.timestamp - 10);
        uint64 validUntil = uint64(block.timestamp + 1 hours + 1);
        bytes32 digest = controller.digest(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveAttestationController.AttestationValidityTooLong.selector,
                validUntil,
                uint64(block.timestamp + 1 hours)
            )
        );
        controller.attestBalance(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1,
            _signatures(digest, 3, false)
        );
    }

    function testExpiredAttestationCannotBeSubmitted() public {
        uint64 observedAt = uint64(block.timestamp - 20 minutes);
        uint64 validUntil = uint64(block.timestamp - 1);
        bytes32 digest = controller.digest(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            uint64(block.timestamp + 10 minutes),
            1
        );
        bytes[] memory signatures = _signatures(digest, 3, false);

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveAttestationController.AttestationExpired.selector,
                validUntil
            )
        );
        controller.attestBalance(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1,
            signatures
        );
    }

    function testOnlyConfiguredReserveSignersCanAttest() public {
        uint64 observedAt = uint64(block.timestamp - 30);
        uint64 validUntil = uint64(block.timestamp + 10 minutes);
        bytes32 digest = controller.digest(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1
        );

        // Sign with an unconfigured EOA and two configured signers.
        uint256 unconfiguredKey = 0x123456;
        address unconfigured = vm.addr(unconfiguredKey);
        (uint8 v0, bytes32 r0, bytes32 s0) = vm.sign(unconfiguredKey, digest);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(_keys()[0], digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(_keys()[1], digest);

        address[3] memory recovered = [unconfigured, vm.addr(_keys()[0]), vm.addr(_keys()[1])];
        bytes[3] memory raw = [
            abi.encodePacked(r0, s0, v0),
            abi.encodePacked(r1, s1, v1),
            abi.encodePacked(r2, s2, v2)
        ];
        for (uint256 i; i < recovered.length; ++i) {
            for (uint256 j = i + 1; j < recovered.length; ++j) {
                if (uint160(recovered[j]) < uint160(recovered[i])) {
                    (recovered[i], recovered[j]) = (recovered[j], recovered[i]);
                    (raw[i], raw[j]) = (raw[j], raw[i]);
                }
            }
        }
        bytes[] memory signatures = new bytes[](3);
        for (uint256 i; i < signatures.length; ++i) signatures[i] = raw[i];

        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveAttestationController.UnauthorizedReserveSigner.selector,
                unconfigured
            )
        );
        controller.attestBalance(
            REPORT_ID,
            ASSET_ID,
            100,
            EVIDENCE_HASH,
            observedAt,
            validUntil,
            1,
            signatures
        );
    }

    function _keys() internal pure returns (uint256[] memory keys) {
        keys = new uint256[](5);
        keys[0] = KEY_1;
        keys[1] = KEY_2;
        keys[2] = KEY_3;
        keys[3] = KEY_4;
        keys[4] = KEY_5;
    }

    function _signatures(bytes32 digest, uint256 count, bool reverse)
        internal
        returns (bytes[] memory signatures)
    {
        uint256[] memory keys = _keys();
        // Sort by numeric recovered EVM address, matching the Solidity verifier.
        for (uint256 i; i < keys.length; ++i) {
            for (uint256 j = i + 1; j < keys.length; ++j) {
                if (uint160(vm.addr(keys[j])) < uint160(vm.addr(keys[i]))) {
                    (keys[i], keys[j]) = (keys[j], keys[i]);
                }
            }
        }

        signatures = new bytes[](count);
        for (uint256 i; i < count; ++i) {
            uint256 key = reverse ? keys[keys.length - 1 - i] : keys[i];
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
            signatures[i] = abi.encodePacked(r, s, v);
        }
    }
}
