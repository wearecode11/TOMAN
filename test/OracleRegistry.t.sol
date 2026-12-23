// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {OracleRegistry} from "../src/oracle/OracleRegistry.sol";

contract OracleRegistryTest is Test {
    OracleRegistry internal registry;
    bytes32 internal identityClaim = keccak256("IDENTITY_MATCH");
    bytes32 internal bankClaim = keccak256("BANK_ACCOUNT_OWNER_MATCH");

    address internal oracleAdmin = makeAddr("oracle-admin");
    address internal oracleA = makeAddr("oracle-a");
    address internal oracleB = makeAddr("oracle-b");
    address internal oracleC = makeAddr("oracle-c");

    function setUp() public {
        registry = new OracleRegistry(address(this), oracleAdmin);
    }

    function testOracleAuthorizationIsClaimScoped() public {
        vm.prank(oracleAdmin);
        registry.setOracle(oracleA, identityClaim, true, 0);

        assertTrue(registry.isAuthorized(oracleA, identityClaim));
        assertFalse(registry.isAuthorized(oracleA, bankClaim));
    }

    function testExpiredOracleIsNotAuthorized() public {
        vm.prank(oracleAdmin);
        registry.setOracle(oracleA, identityClaim, true, uint64(block.timestamp + 1));

        assertTrue(registry.isAuthorized(oracleA, identityClaim));
        vm.warp(block.timestamp + 2);
        assertFalse(registry.isAuthorized(oracleA, identityClaim));
    }

    function testDeactivatedOracleCannotSatisfyQuorum() public {
        vm.startPrank(oracleAdmin);
        registry.setOracle(oracleA, identityClaim, true, 0);
        registry.setOracle(oracleB, identityClaim, true, 0);
        registry.setQuorumThreshold(identityClaim, 2);
        registry.setOracle(oracleB, identityClaim, false, 0);
        vm.stopPrank();

        address[] memory signers = new address[](2);
        signers[0] = oracleA < oracleB ? oracleA : oracleB;
        signers[1] = oracleA < oracleB ? oracleB : oracleA;

        vm.expectRevert(
            abi.encodeWithSelector(
                OracleRegistry.OracleNotAuthorized.selector, oracleB, identityClaim
            )
        );
        registry.verifyQuorum(identityClaim, signers);
    }

    function testQuorumRequiresDistinctSortedAuthorizedSigners() public {
        vm.startPrank(oracleAdmin);
        registry.setOracle(oracleA, identityClaim, true, 0);
        registry.setOracle(oracleB, identityClaim, true, 0);
        registry.setOracle(oracleC, identityClaim, true, 0);
        registry.setQuorumThreshold(identityClaim, 2);
        vm.stopPrank();

        address first = oracleA < oracleB ? oracleA : oracleB;
        address second = oracleA < oracleB ? oracleB : oracleA;
        address[] memory signers = new address[](2);
        signers[0] = first;
        signers[1] = second;

        assertTrue(registry.verifyQuorum(identityClaim, signers));

        signers[1] = first;
        vm.expectRevert(OracleRegistry.SignersNotStrictlyAscending.selector);
        registry.verifyQuorum(identityClaim, signers);
    }

    function testQuorumThresholdIsPerClaim() public {
        vm.startPrank(oracleAdmin);
        registry.setQuorumThreshold(identityClaim, 2);
        registry.setQuorumThreshold(bankClaim, 3);
        vm.stopPrank();

        assertEq(registry.quorumThreshold(identityClaim), 2);
        assertEq(registry.quorumThreshold(bankClaim), 3);
    }

    function testOnlyOracleAdminCanChangeRegistry() public {
        vm.expectRevert();
        registry.setOracle(oracleA, identityClaim, true, 0);
    }

    function testRejectsZeroThreshold() public {
        vm.prank(oracleAdmin);
        vm.expectRevert(
            abi.encodeWithSelector(OracleRegistry.InvalidThreshold.selector, uint8(0))
        );
        registry.setQuorumThreshold(identityClaim, 0);
    }
}
