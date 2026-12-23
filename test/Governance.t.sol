// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {TomanToken} from "../src/TomanToken.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {HolderAssembly} from "../src/HolderAssembly.sol";
import {CoalitionManager} from "../src/CoalitionManager.sol";
import {TomanTimelock} from "../src/TomanTimelock.sol";
import {DualChamberGovernor} from "../src/DualChamberGovernor.sol";

contract GovernanceTarget {
    uint256 public value;

    function setValue(uint256 newValue) external {
        value = newValue;
    }
}

contract GovernanceTest is Test {
    TomanToken internal token;
    IdentityRegistry internal identities;
    HolderAssembly internal holderAssemblyContract;
    CoalitionManager internal coalitions;
    TomanTimelock internal timelock;
    DualChamberGovernor internal governor;
    GovernanceTarget internal target;

    address internal alice;
    address internal bob;
    address internal carol;
    address internal outsider;

    function setUp() public {
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        carol = makeAddr("carol");
        outsider = makeAddr("outsider");

        token = new TomanToken(address(this), address(this), address(this));
        token.setIssuanceController(address(this));
        token.mint(alice, 600 ether);
        token.mint(bob, 400 ether);
        vm.prank(alice);
        token.delegate(alice);
        vm.prank(bob);
        token.delegate(bob);

        identities = new IdentityRegistry(address(this), address(this));
        holderAssemblyContract = new HolderAssembly(address(identities));
        identities.setHolderAssembly(address(holderAssemblyContract));

        identities.registerIdentity(alice, keccak256("identity-alice-secret-commitment"));
        identities.registerIdentity(bob, keccak256("identity-bob-secret-commitment"));
        identities.registerIdentity(carol, keccak256("identity-carol-secret-commitment"));

        coalitions = new CoalitionManager(address(identities));
        timelock = new TomanTimelock(address(this));
        governor = new DualChamberGovernor(
            address(token),
            address(identities),
            address(holderAssemblyContract),
            address(timelock)
        );

        timelock.grantRole(timelock.PROPOSER_ROLE(), address(governor));
        timelock.grantRole(timelock.CANCELLER_ROLE(), address(governor));
        timelock.renounceRole(timelock.DEFAULT_ADMIN_ROLE(), address(this));

        target = new GovernanceTarget();

        // Move all setup checkpoints into a block strictly before proposal snapshots.
        vm.roll(block.number + 1);
    }

    function _createProposal() internal returns (bytes32 proposalId) {
        address[] memory targets = new address[](1);
        targets[0] = address(target);
        uint256[] memory values = new uint256[](1);
        bytes[] memory calldatas = new bytes[](1);
        calldatas[0] = abi.encodeCall(GovernanceTarget.setValue, (42));
        vm.prank(alice);
        proposalId = governor.propose(targets, values, calldatas, "Set governance test value");
    }

    function _castBothChambersFor(bytes32 proposalId) internal {
        vm.prank(alice);
        governor.castTokenVote(proposalId, 1);
        vm.prank(bob);
        governor.castTokenVote(proposalId, 1);
        vm.prank(bob);
        governor.castHolderVote(proposalId, 1);
    }

    function testIdentityCommitmentCanOnlyHaveOneActiveWallet() public {
        bytes32 commitment = keccak256("unique-person");
        address firstWallet = makeAddr("unique-identity-wallet");
        identities.registerIdentity(firstWallet, commitment);

        vm.expectRevert(
            abi.encodeWithSelector(
                IdentityRegistry.IdentityAlreadyActive.selector,
                commitment
            )
        );
        identities.registerIdentity(outsider, commitment);
    }

    function testIdentityWalletCannotBeRegisteredTwice() public {
        identities.registerIdentity(outsider, keccak256("another-person"));

        vm.expectRevert(
            abi.encodeWithSelector(IdentityRegistry.WalletAlreadyVerified.selector, alice)
        );
        identities.registerIdentity(alice, keccak256("different-person"));
    }

    function testDelegationMovesExistingHumanVotesAndSnapshotIsHistorical() public {
        vm.prank(alice);
        holderAssemblyContract.delegate(bob);
        vm.prank(carol);
        holderAssemblyContract.delegate(bob);

        vm.roll(block.number + 1);
        uint256 snapshot = block.number - 1;

        assertEq(holderAssemblyContract.getPastMemberCount(snapshot), 3);
        assertEq(holderAssemblyContract.getPastVotes(bob, snapshot), 3);

        // A later delegation change does not rewrite the snapshot used by an open proposal.
        vm.prank(carol);
        holderAssemblyContract.delegate(carol);
        assertEq(holderAssemblyContract.getPastVotes(bob, snapshot), 3);
        assertEq(holderAssemblyContract.getPastVotes(carol, snapshot), 0);
    }

    function testCoalitionMembershipDoesNotCreateAdditionalVotes() public {
        bytes32 coalitionName = keccak256("small-holder-coalition");
        vm.prank(alice);
        bytes32 coalitionId = coalitions.createCoalition(coalitionName, bob);
        vm.prank(carol);
        coalitions.joinCoalition(coalitionId);

        assertTrue(coalitions.isActiveMember(coalitionId, alice));
        assertTrue(coalitions.isActiveMember(coalitionId, carol));
        assertEq(holderAssemblyContract.memberCount(), 3);
        assertEq(holderAssemblyContract.getVotes(bob), 1);

        vm.prank(carol);
        holderAssemblyContract.delegate(bob);
        assertEq(holderAssemblyContract.getVotes(bob), 2);
    }

    function testBothChambersMustPassAndTimelockEnforces72Hours() public {
        vm.prank(alice);
        holderAssemblyContract.delegate(bob);
        vm.prank(carol);
        holderAssemblyContract.delegate(bob);
        vm.roll(block.number + 1);

        bytes32 proposalId = _createProposal();
        _castBothChambersFor(proposalId);

        vm.warp(governor.proposalDeadline(proposalId) + 1);
        assertTrue(governor.proposalSucceeded(proposalId));
        assertEq(
            uint256(governor.state(proposalId)),
            uint256(DualChamberGovernor.ProposalState.Succeeded)
        );

        governor.queue(proposalId);
        assertEq(
            uint256(governor.state(proposalId)),
            uint256(DualChamberGovernor.ProposalState.Queued)
        );

        vm.expectRevert();
        governor.execute(proposalId);

        vm.warp(block.timestamp + 72 hours + 1);
        governor.execute(proposalId);
        assertEq(target.value(), 42);
        assertEq(
            uint256(governor.state(proposalId)),
            uint256(DualChamberGovernor.ProposalState.Executed)
        );
    }

    function testTokenChamberVoteWeightIsProportionalToTOMAN() public {
        bytes32 proposalId = _createProposal();

        vm.prank(alice);
        governor.castTokenVote(proposalId, 1);
        vm.prank(bob);
        governor.castTokenVote(proposalId, 0);

        (uint256 tokenAgainst, uint256 tokenFor,,,,) = governor.proposalVotes(proposalId);
        assertEq(tokenFor, 600 ether);
        assertEq(tokenAgainst, 400 ether);
    }

    function testHolderChamberFailureDefeatsProposalEvenIfTokenChamberApproves() public {
        bytes32 proposalId = _createProposal();

        vm.prank(alice);
        governor.castTokenVote(proposalId, 1);
        vm.prank(bob);
        governor.castTokenVote(proposalId, 1);

        vm.prank(alice);
        governor.castHolderVote(proposalId, 1);
        vm.prank(bob);
        governor.castHolderVote(proposalId, 0);
        vm.prank(carol);
        governor.castHolderVote(proposalId, 0);

        vm.warp(governor.proposalDeadline(proposalId) + 1);
        assertFalse(governor.proposalSucceeded(proposalId));
        assertEq(
            uint256(governor.state(proposalId)),
            uint256(DualChamberGovernor.ProposalState.Defeated)
        );
    }

    function testTokenChamberFailureDefeatsProposalEvenIfHumansApprove() public {
        bytes32 proposalId = _createProposal();

        vm.prank(alice);
        governor.castTokenVote(proposalId, 1);
        vm.prank(bob);
        governor.castTokenVote(proposalId, 0);

        vm.prank(alice);
        governor.castHolderVote(proposalId, 1);
        vm.prank(bob);
        governor.castHolderVote(proposalId, 1);
        vm.prank(carol);
        governor.castHolderVote(proposalId, 1);

        vm.warp(governor.proposalDeadline(proposalId) + 1);
        assertFalse(governor.proposalSucceeded(proposalId));
        assertEq(
            uint256(governor.state(proposalId)),
            uint256(DualChamberGovernor.ProposalState.Defeated)
        );
    }

    function testDelegateCannotCastHumanBallotTwice() public {
        vm.prank(alice);
        holderAssemblyContract.delegate(bob);
        vm.prank(carol);
        holderAssemblyContract.delegate(bob);
        vm.roll(block.number + 1);

        bytes32 proposalId = _createProposal();
        vm.prank(bob);
        governor.castHolderVote(proposalId, 1);

        vm.expectRevert(
            abi.encodeWithSelector(
                DualChamberGovernor.AlreadyVoted.selector,
                proposalId,
                bob
            )
        );
        vm.prank(bob);
        governor.castHolderVote(proposalId, 0);
    }

    function testProposerCanCancelBeforeExecution() public {
        bytes32 proposalId = _createProposal();
        vm.prank(alice);
        governor.cancelProposal(proposalId);

        assertEq(
            uint256(governor.state(proposalId)),
            uint256(DualChamberGovernor.ProposalState.Cancelled)
        );
    }

    function testOnlyVerifiedMemberCanDelegate() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                HolderAssembly.NotVerifiedMember.selector,
                outsider
            )
        );
        vm.prank(outsider);
        holderAssemblyContract.delegate(alice);
    }

    function testOnlyVerifiedMemberCanBeSelectedAsDelegatee() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                HolderAssembly.NotVerifiedMember.selector,
                outsider
            )
        );
        vm.prank(alice);
        holderAssemblyContract.delegate(outsider);
    }

    function testCoalitionRepresentativeMustBeVerified() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                CoalitionManager.NotVerifiedMember.selector,
                outsider
            )
        );
        vm.prank(alice);
        coalitions.createCoalition(keccak256("invalid-representative-group"), outsider);
    }

    function testRevocationInvalidatesPreviouslySignedDelegation() public {
        uint256 privateKey = 0xCA702;
        address member = vm.addr(privateKey);
        identities.registerIdentity(member, keccak256("identity-before-revocation"));

        uint256 deadline = block.timestamp + 1 days;
        uint256 nonce = holderAssemblyContract.nonces(member);
        bytes32 domainTypeHash = keccak256(
            "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
        );
        bytes32 domainSeparator = keccak256(
            abi.encode(
                domainTypeHash,
                keccak256("TOMAN Holder Delegation"),
                keccak256("1"),
                block.chainid,
                address(holderAssemblyContract)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                holderAssemblyContract.DELEGATION_TYPEHASH(),
                member,
                bob,
                nonce,
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        bytes memory signature = abi.encodePacked(r, s, v);

        identities.revokeIdentity(member, keccak256("revocation-reason"));
        identities.registerIdentity(member, keccak256("identity-after-revocation"));

        assertEq(holderAssemblyContract.nonces(member), nonce + 1);
        vm.expectRevert(HolderAssembly.InvalidSignature.selector);
        vm.prank(outsider);
        holderAssemblyContract.delegateBySig(member, bob, deadline, signature);
    }


    function testEIP712DelegationAndDirectChangeInvalidateOldSignature() public {
        uint256 privateKey = 0xA11CE;
        address member = vm.addr(privateKey);
        identities.registerIdentity(member, keccak256("identity-signature-member"));

        uint256 deadline = block.timestamp + 1 days;
        uint256 nonce = holderAssemblyContract.nonces(member);
        bytes32 domainTypeHash = keccak256(
            "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
        );
        bytes32 domainSeparator = keccak256(
            abi.encode(
                domainTypeHash,
                keccak256("TOMAN Holder Delegation"),
                keccak256("1"),
                block.chainid,
                address(holderAssemblyContract)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                holderAssemblyContract.DELEGATION_TYPEHASH(),
                member,
                bob,
                nonce,
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, digest);
        bytes memory signature = abi.encodePacked(r, s, v);

        vm.prank(outsider);
        holderAssemblyContract.delegateBySig(member, bob, deadline, signature);
        assertEq(holderAssemblyContract.getVotes(bob), 2);
        assertEq(holderAssemblyContract.nonces(member), 1);

        vm.prank(member);
        holderAssemblyContract.delegate(member);
        assertEq(holderAssemblyContract.getVotes(bob), 1);
        assertEq(holderAssemblyContract.getVotes(member), 1);
        assertEq(holderAssemblyContract.nonces(member), 2);

        vm.expectRevert();
        vm.prank(outsider);
        holderAssemblyContract.delegateBySig(member, bob, deadline, signature);
    }

    function testWalletRecoveryPreservesOneHumanVoteAndDelegation() public {
        vm.prank(alice);
        holderAssemblyContract.delegate(bob);
        vm.roll(block.number + 1);
        uint256 beforeRecoverySnapshot = block.number - 1;

        address replacement = makeAddr("alice-replacement-wallet");
        bytes32 commitment = identities.identityCommitmentOf(alice);
        uint256 oldWalletNonce = holderAssemblyContract.nonces(alice);
        identities.replaceWallet(alice, replacement, keccak256("verified-wallet-recovery"));

        assertEq(holderAssemblyContract.nonces(alice), oldWalletNonce + 1);
        assertFalse(identities.isVerified(alice));
        assertTrue(identities.isVerified(replacement));
        assertEq(holderAssemblyContract.memberCount(), 3);

        vm.roll(block.number + 1);
        uint256 afterRecoverySnapshot = block.number - 1;
        assertEq(holderAssemblyContract.getPastMemberCount(beforeRecoverySnapshot), 3);
        assertEq(holderAssemblyContract.getPastMemberCount(afterRecoverySnapshot), 3);
        assertEq(holderAssemblyContract.getPastVotes(bob, beforeRecoverySnapshot), 2);
        assertEq(holderAssemblyContract.getPastVotes(bob, afterRecoverySnapshot), 2);
        assertEq(identities.activeWalletForCommitment(commitment), replacement);
    }

    function testIdentityRevocationRemovesCurrentHumanVotingUnitButNotPastSnapshot() public {
        vm.roll(100);
        uint256 beforeRevocationSnapshot = 99;

        uint256 nonceBeforeRevocation = holderAssemblyContract.nonces(carol);
        identities.revokeIdentity(carol, keccak256("verified-revocation-reason"));
        assertEq(holderAssemblyContract.memberCount(), 2);
        assertEq(holderAssemblyContract.nonces(carol), nonceBeforeRevocation + 1);

        vm.roll(101);
        uint256 afterRevocationSnapshot = 100;

        assertEq(holderAssemblyContract.getPastMemberCount(beforeRevocationSnapshot), 3);
        assertEq(holderAssemblyContract.getPastVotes(carol, beforeRevocationSnapshot), 1);
        assertEq(holderAssemblyContract.getPastMemberCount(afterRevocationSnapshot), 2);
        assertEq(holderAssemblyContract.getPastVotes(carol, afterRevocationSnapshot), 0);
    }

    function testRevokedDelegateCannotCastAndMembersCanRedelegate() public {
        vm.prank(alice);
        holderAssemblyContract.delegate(bob);

        bytes32 proposalBeforeRevocation = _createProposal();
        identities.revokeIdentity(bob, keccak256("delegate-revocation-reason"));

        vm.expectRevert(
            abi.encodeWithSelector(
                DualChamberGovernor.NotVerifiedRepresentative.selector,
                bob
            )
        );
        vm.prank(bob);
        governor.castHolderVote(proposalBeforeRevocation, 1);

        // A still-verified member can move their one existing vote away from a revoked delegate.
        vm.prank(alice);
        holderAssemblyContract.delegate(carol);
        assertEq(holderAssemblyContract.getVotes(bob), 0);
        assertEq(holderAssemblyContract.getVotes(carol), 2);

        bytes32 proposalAfterRedelegation = _createProposal();
        vm.prank(carol);
        governor.castHolderVote(proposalAfterRedelegation, 1);
    }

    function testCannotLowerTimelockBelow72Hours() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                TomanTimelock.DelayBelowMinimum.selector,
                1 hours,
                72 hours
            )
        );
        timelock.updateDelay(1 hours);
    }
}
