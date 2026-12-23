// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {ConsentRegistry} from "../src/oracle/ConsentRegistry.sol";

contract ConsentRegistryTest is Test {
    ConsentRegistry internal registry;
    address internal user = makeAddr("user");
    address internal requester = makeAddr("merchant");
    address internal consumer = makeAddr("attestation-verifier");
    bytes32 internal consentId = keccak256("consent-1");
    bytes32 internal subject = keccak256("subject-commitment");
    bytes32 internal purpose = keccak256("credit-assessment-for-trade-123");
    bytes32 internal scopes = keccak256("credit-risk-band,turnover-band");

    function setUp() public {
        registry = new ConsentRegistry(address(this), consumer);
    }

    function _grant(uint32 maxUses) internal {
        vm.prank(user);
        registry.grantConsent(
            consentId, subject, requester, purpose, scopes, uint64(block.timestamp + 1 days), maxUses
        );
    }

    function testGrantAndConsumeScopedConsent() public {
        _grant(2);
        vm.prank(consumer);
        registry.consumeConsent(consentId, subject, requester, purpose, scopes);
        ConsentRegistry.Consent memory c = registry.getConsent(consentId);
        assertEq(c.uses, 1);
        assertFalse(c.revoked);
    }

    function testConsentCannotBeUsedForDifferentPurposeOrScope() public {
        _grant(1);
        vm.prank(consumer);
        vm.expectRevert(
            abi.encodeWithSelector(ConsentRegistry.ConsentScopeMismatch.selector, consentId)
        );
        registry.consumeConsent(consentId, subject, requester, keccak256("other-purpose"), scopes);
    }

    function testRevokedConsentCannotBeConsumed() public {
        _grant(1);
        vm.prank(user);
        registry.revokeConsent(consentId);
        vm.prank(consumer);
        vm.expectRevert(
            abi.encodeWithSelector(ConsentRegistry.ConsentUnavailable.selector, consentId)
        );
        registry.consumeConsent(consentId, subject, requester, purpose, scopes);
    }

    function testConsentExpires() public {
        _grant(1);
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(consumer);
        vm.expectRevert(
            abi.encodeWithSelector(ConsentRegistry.ConsentUnavailable.selector, consentId)
        );
        registry.consumeConsent(consentId, subject, requester, purpose, scopes);
    }

    function testConsentUseLimitIsEnforced() public {
        _grant(1);
        vm.startPrank(consumer);
        registry.consumeConsent(consentId, subject, requester, purpose, scopes);
        vm.expectRevert(
            abi.encodeWithSelector(ConsentRegistry.ConsentUnavailable.selector, consentId)
        );
        registry.consumeConsent(consentId, subject, requester, purpose, scopes);
        vm.stopPrank();
    }

    function testOnlyConfiguredVerifierCanConsume() public {
        _grant(1);
        vm.expectRevert();
        registry.consumeConsent(consentId, subject, requester, purpose, scopes);
    }

    function testOnlySubjectWalletCanRevoke() public {
        _grant(1);
        vm.expectRevert(
            abi.encodeWithSelector(ConsentRegistry.ConsentUnavailable.selector, consentId)
        );
        registry.revokeConsent(consentId);
    }
}
