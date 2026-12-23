// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {OracleRegistry} from "../src/oracle/OracleRegistry.sol";
import {ConsentRegistry} from "../src/oracle/ConsentRegistry.sol";
import {AttestationVerifier} from "../src/oracle/AttestationVerifier.sol";

contract AttestationVerifierTest is Test {
    uint256 internal constant PK_A = 0xA11CE;
    uint256 internal constant PK_B = 0xB0B;
    OracleRegistry internal oracleRegistry;
    ConsentRegistry internal consentRegistry;
    AttestationVerifier internal verifier;
    address internal signerA;
    address internal signerB;
    bytes32 internal claimType = keccak256("CREDIT_RISK_BAND");
    bytes32 internal subject = keccak256("subject-commitment");
    bytes32 internal purpose = keccak256("credit-assessment-for-trade");
    bytes32 internal scopes = keccak256("credit-risk-band");
    bytes32 internal consentId = keccak256("consent-unique-id");

    function setUp() public {
        signerA = vm.addr(PK_A);
        signerB = vm.addr(PK_B);
        oracleRegistry = new OracleRegistry(address(this), address(this));
        vm.startPrank(address(this));
        oracleRegistry.setOracle(signerA, claimType, true, 0);
        oracleRegistry.setOracle(signerB, claimType, true, 0);
        oracleRegistry.setOracle(makeAddr("authorized-but-not-signing"), claimType, true, 0);
        oracleRegistry.setQuorumThreshold(claimType, 2);
        vm.stopPrank();

        consentRegistry = new ConsentRegistry(address(this), address(this));
        verifier = new AttestationVerifier(
            address(this), address(this), oracleRegistry, consentRegistry
        );
        consentRegistry.grantRole(consentRegistry.CONSENT_CONSUMER_ROLE(), address(verifier));
        verifier.setMaxAttestationLifetime(claimType, 30 days);
    }

    function _attestation(bytes32 id, bytes32 consent) internal view returns (AttestationVerifier.Attestation memory a) {
        a = AttestationVerifier.Attestation({
            attestationId: id,
            subjectCommitment: subject,
            claimType: claimType,
            claimValueHash: keccak256("risk-band-medium"),
            purposeHash: consent == bytes32(0) ? bytes32(0) : purpose,
            scopesHash: consent == bytes32(0) ? bytes32(0) : scopes,
            consentId: consent,
            issuedAt: uint64(block.timestamp),
            expiresAt: uint64(block.timestamp + 1 days),
            nonce: 1,
            evidenceHash: keccak256("encrypted-evidence-digest"),
            schemaVersion: 1
        });
    }

    function _signatures(AttestationVerifier.Attestation memory a)
        internal
        view
        returns (address[] memory signers, bytes[] memory signatures)
    {
        signers = new address[](2);
        signatures = new bytes[](2);
        bytes32 d = verifier.digest(a);
        if (signerA < signerB) {
            signers[0] = signerA;
            signers[1] = signerB;
            signatures[0] = _sign(PK_A, d);
            signatures[1] = _sign(PK_B, d);
        } else {
            signers[0] = signerB;
            signers[1] = signerA;
            signatures[0] = _sign(PK_B, d);
            signatures[1] = _sign(PK_A, d);
        }
    }

    function _sign(uint256 pk, bytes32 d) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return abi.encodePacked(r, s, v);
    }

    function testGatewayEip712DigestMatchesSolidityFixture() public {
        vm.chainId(31337);
        address fixedVerifier = address(0x000000000000000000000000000000000000dEaD);
        vm.etch(fixedVerifier, address(verifier).code);
        AttestationVerifier.Attestation memory a = AttestationVerifier.Attestation({
            attestationId: bytes32(uint256(0x1111111111111111111111111111111111111111111111111111111111111111)),
            subjectCommitment: bytes32(uint256(0x2222222222222222222222222222222222222222222222222222222222222222)),
            claimType: bytes32(uint256(0x3333333333333333333333333333333333333333333333333333333333333333)),
            claimValueHash: bytes32(uint256(0x4444444444444444444444444444444444444444444444444444444444444444)),
            purposeHash: bytes32(uint256(0x5555555555555555555555555555555555555555555555555555555555555555)),
            scopesHash: bytes32(uint256(0x6666666666666666666666666666666666666666666666666666666666666666)),
            consentId: bytes32(uint256(0x7777777777777777777777777777777777777777777777777777777777777777)),
            issuedAt: 1_700_000_000,
            expiresAt: 1_700_000_300,
            nonce: 7,
            evidenceHash: bytes32(uint256(0x8888888888888888888888888888888888888888888888888888888888888888)),
            schemaVersion: 1
        });
        bytes32 actual = AttestationVerifier(fixedVerifier).digest(a);
        assertEq(actual, 0xef560c5c7b3007fadd3104daeb2992c1eaaf0cb8abf2094b3389a8162d81e5b8);
    }

    function testThresholdSignaturesAnchorMinimalAttestation() public {
        AttestationVerifier.Attestation memory a = _attestation(keccak256("attestation-1"), bytes32(0));
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        bytes32 id = verifier.verifyAndStore(a, address(this), signers, signatures);

        assertEq(id, a.attestationId);
        assertTrue(verifier.isValid(id, subject, claimType));
        AttestationVerifier.StoredAttestation memory stored = verifier.getAttestation(id);
        assertEq(stored.claimValueHash, a.claimValueHash);
        assertEq(stored.issuerSetHash, keccak256(abi.encode(signers)));
    }

    function testAttestationLifetimeCannotExceedClaimPolicy() public {
        AttestationVerifier.Attestation memory a = _attestation(keccak256("attestation-too-long"), bytes32(0));
        a.expiresAt = uint64(block.timestamp + 31 days);
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        vm.expectRevert(
            abi.encodeWithSelector(
                AttestationVerifier.AttestationLifetimeTooLong.selector, uint64(31 days), uint64(30 days)
            )
        );
        verifier.verifyAndStore(a, address(this), signers, signatures);
    }

    function testClaimWithoutValidityPolicyIsRejected() public {
        bytes32 unconfiguredClaim = keccak256("UNCONFIGURED_CLAIM");
        AttestationVerifier.Attestation memory a = _attestation(keccak256("attestation-no-policy"), bytes32(0));
        a.claimType = unconfiguredClaim;
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        vm.expectRevert(
            abi.encodeWithSelector(AttestationVerifier.ClaimValidityPolicyNotConfigured.selector, unconfiguredClaim)
        );
        verifier.verifyAndStore(a, address(this), signers, signatures);
    }

    function testAttestationIdAndSubjectClaimNonceCannotBeReplayed() public {
        AttestationVerifier.Attestation memory a = _attestation(keccak256("attestation-replay"), bytes32(0));
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        verifier.verifyAndStore(a, address(this), signers, signatures);

        vm.expectRevert(
            abi.encodeWithSelector(
                AttestationVerifier.AttestationAlreadyConsumed.selector, a.attestationId
            )
        );
        verifier.verifyAndStore(a, address(this), signers, signatures);
    }

    function testConsentRequiredClaimNeedsExactUserConsent() public {
        verifier.setConsentRequired(claimType, true);
        address user = makeAddr("consenting-user");
        vm.prank(user);
        consentRegistry.grantConsent(
            consentId,
            subject,
            address(this),
            purpose,
            scopes,
            uint64(block.timestamp + 1 days),
            1
        );

        AttestationVerifier.Attestation memory a = _attestation(
            keccak256("attestation-with-consent"), consentId
        );
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        verifier.verifyAndStore(a, address(this), signers, signatures);
        assertTrue(verifier.isValid(a.attestationId, subject, claimType));
        assertEq(consentRegistry.getConsent(consentId).uses, 1);
    }

    function testConsentCannotBeBypassedByChangingRequester() public {
        verifier.setConsentRequired(claimType, true);
        AttestationVerifier.Attestation memory a = _attestation(
            keccak256("attestation-no-consent"), consentId
        );
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        vm.expectRevert(AttestationVerifier.RequesterMustBeCaller.selector);
        verifier.verifyAndStore(a, makeAddr("other-requester"), signers, signatures);
    }

    function testSignerWhoActuallySignedCanRevokeAttestation() public {
        AttestationVerifier.Attestation memory a = _attestation(keccak256("attestation-signer-revoke"), bytes32(0));
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        verifier.verifyAndStore(a, address(this), signers, signatures);

        assertTrue(verifier.isAttestationSigner(a.attestationId, signerA));
        vm.prank(signerA);
        verifier.revoke(a.attestationId);
        assertFalse(verifier.isValid(a.attestationId, subject, claimType));
    }

    function testAuthorizedButNonSigningOracleCannotRevokeAttestation() public {
        AttestationVerifier.Attestation memory a = _attestation(keccak256("attestation-non-signer-revoke"), bytes32(0));
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        verifier.verifyAndStore(a, address(this), signers, signatures);

        address nonSigner = makeAddr("authorized-but-not-signing");
        assertFalse(verifier.isAttestationSigner(a.attestationId, nonSigner));
        vm.prank(nonSigner);
        vm.expectRevert(AttestationVerifier.UnauthorizedRevocation.selector);
        verifier.revoke(a.attestationId);
        assertTrue(verifier.isValid(a.attestationId, subject, claimType));
    }

    function testAdminCanRevokeAnchoredAttestation() public {
        AttestationVerifier.Attestation memory a = _attestation(keccak256("attestation-revoke"), bytes32(0));
        (address[] memory signers, bytes[] memory signatures) = _signatures(a);
        verifier.verifyAndStore(a, address(this), signers, signatures);
        verifier.revoke(a.attestationId);
        assertFalse(verifier.isValid(a.attestationId, subject, claimType));
    }
}
