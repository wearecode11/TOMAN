// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

interface IVerifiedIdentityRegistry {
    function isVerified(address wallet) external view returns (bool);
}

/// @title HolderAssembly
/// @notice One verified identity contributes exactly one human vote, checkpointed for proposal snapshots.
/// @dev Delegation moves existing voting units; it never creates additional voting units.
contract HolderAssembly is EIP712 {
    bytes32 public constant DELEGATION_TYPEHASH =
        keccak256("Delegation(address member,address delegatee,uint256 nonce,uint256 deadline)");

    struct Checkpoint {
        uint48 fromBlock;
        uint208 votes;
    }

    IVerifiedIdentityRegistry public immutable identityRegistry;
    uint256 public memberCount;
    mapping(address member => bool active) public isMember;
    mapping(address member => address delegatee) public delegates;
    mapping(address member => uint256 nonce) public nonces;

    mapping(address account => Checkpoint[]) private _voteCheckpoints;
    Checkpoint[] private _memberCountCheckpoints;

    error OnlyIdentityRegistry();
    error NotVerifiedMember(address member);
    error ZeroDelegate();
    error ExpiredSignature();
    error InvalidSignature();
    error FutureLookup(uint256 blockNumber);
    error CheckpointOverflow();

    event MemberAdded(address indexed member);
    event MemberRevoked(address indexed member);
    event MemberWalletReplaced(address indexed oldWallet, address indexed newWallet);
    event DelegateChanged(address indexed delegator, address indexed fromDelegate, address indexed toDelegate);
    event DelegateVotesChanged(address indexed delegate, uint256 previousVotes, uint256 newVotes);

    constructor(address registry)
        EIP712("TOMAN Holder Delegation", "1")
    {
        require(registry != address(0), "ZERO_REGISTRY");
        identityRegistry = IVerifiedIdentityRegistry(registry);
    }

    modifier onlyIdentityRegistry() {
        if (msg.sender != address(identityRegistry)) revert OnlyIdentityRegistry();
        _;
    }

    function delegate(address delegatee) external {
        _requireVerifiedMember(msg.sender);
        nonces[msg.sender] += 1; // invalidate any previously signed delegation
        _delegate(msg.sender, delegatee);
    }

    /// @notice Gas-sponsored delegation. The member signs the exact delegate, nonce and deadline.
    function delegateBySig(
        address member,
        address delegatee,
        uint256 deadline,
        bytes calldata signature
    ) external {
        if (block.timestamp > deadline) revert ExpiredSignature();
        _requireVerifiedMember(member);

        uint256 nonce = nonces[member];
        bytes32 structHash = keccak256(
            abi.encode(DELEGATION_TYPEHASH, member, delegatee, nonce, deadline)
        );
        address signer = ECDSA.recover(_hashTypedDataV4(structHash), signature);
        if (signer != member) revert InvalidSignature();

        nonces[member] = nonce + 1;
        _delegate(member, delegatee);
    }

    function onMemberAdded(address account) external onlyIdentityRegistry {
        if (isMember[account]) revert NotVerifiedMember(account);
        isMember[account] = true;
        delegates[account] = account;
        memberCount += 1;
        _moveVotingPower(address(0), account, 1);
        _writeMemberCount(memberCount);
        emit MemberAdded(account);
        emit DelegateChanged(account, address(0), account);
    }

    function onMemberRevoked(address account) external onlyIdentityRegistry {
        if (!isMember[account]) revert NotVerifiedMember(account);
        address oldDelegate = delegates[account];
        isMember[account] = false;
        delete delegates[account];
        nonces[account] += 1; // invalidate outstanding signed delegations after revocation
        memberCount -= 1;
        _moveVotingPower(oldDelegate, address(0), 1);
        _writeMemberCount(memberCount);
        emit MemberRevoked(account);
        emit DelegateChanged(account, oldDelegate, address(0));
    }

    function onMemberWalletReplaced(address oldWallet, address newWallet) external onlyIdentityRegistry {
        if (!isMember[oldWallet] || isMember[newWallet]) revert NotVerifiedMember(oldWallet);

        address oldDelegate = delegates[oldWallet];
        address newDelegate = oldDelegate == oldWallet ? newWallet : oldDelegate;

        isMember[oldWallet] = false;
        delete delegates[oldWallet];
        nonces[oldWallet] += 1; // invalidate signatures bound to the recovered wallet
        isMember[newWallet] = true;
        delegates[newWallet] = newDelegate;

        if (oldDelegate == oldWallet) {
            _moveVotingPower(oldWallet, newWallet, 1);
        }

        emit MemberWalletReplaced(oldWallet, newWallet);
        emit DelegateChanged(newWallet, address(0), newDelegate);
    }

    function getVotes(address account) external view returns (uint256) {
        return _latestVotes(_voteCheckpoints[account]);
    }

    function getPastVotes(address account, uint256 blockNumber) external view returns (uint256) {
        _requirePastBlock(blockNumber);
        return _lookup(_voteCheckpoints[account], blockNumber);
    }

    function getPastMemberCount(uint256 blockNumber) external view returns (uint256) {
        _requirePastBlock(blockNumber);
        return _lookup(_memberCountCheckpoints, blockNumber);
    }

    function _requireVerifiedMember(address member) internal view {
        if (!isMember[member] || !identityRegistry.isVerified(member)) {
            revert NotVerifiedMember(member);
        }
    }

    function _delegate(address member, address delegatee) internal {
        if (delegatee == address(0)) revert ZeroDelegate();
        _requireVerifiedMember(delegatee);
        address oldDelegate = delegates[member];
        if (oldDelegate == delegatee) return;
        delegates[member] = delegatee;
        _moveVotingPower(oldDelegate, delegatee, 1);
        emit DelegateChanged(member, oldDelegate, delegatee);
    }

    function _moveVotingPower(address from, address to, uint256 amount) internal {
        if (from == to || amount == 0) return;

        if (from != address(0)) {
            uint256 oldVotes = _latestVotes(_voteCheckpoints[from]);
            uint256 newVotes = oldVotes - amount;
            _writeVotes(_voteCheckpoints[from], newVotes);
            emit DelegateVotesChanged(from, oldVotes, newVotes);
        }

        if (to != address(0)) {
            uint256 oldVotes = _latestVotes(_voteCheckpoints[to]);
            uint256 newVotes = oldVotes + amount;
            _writeVotes(_voteCheckpoints[to], newVotes);
            emit DelegateVotesChanged(to, oldVotes, newVotes);
        }
    }

    function _writeMemberCount(uint256 newCount) internal {
        _writeVotes(_memberCountCheckpoints, newCount);
    }

    function _latestVotes(Checkpoint[] storage checkpoints) internal view returns (uint256) {
        uint256 length = checkpoints.length;
        return length == 0 ? 0 : checkpoints[length - 1].votes;
    }

    function _writeVotes(Checkpoint[] storage checkpoints, uint256 newVotes) internal {
        if (block.number > type(uint48).max || newVotes > type(uint208).max) revert CheckpointOverflow();

        uint48 currentBlock = uint48(block.number);
        uint256 length = checkpoints.length;

        if (length != 0 && checkpoints[length - 1].fromBlock == currentBlock) {
            checkpoints[length - 1].votes = uint208(newVotes);
        } else {
            checkpoints.push(Checkpoint({fromBlock: currentBlock, votes: uint208(newVotes)}));
        }
    }

    function _lookup(Checkpoint[] storage checkpoints, uint256 blockNumber)
        internal
        view
        returns (uint256)
    {
        uint256 low;
        uint256 high = checkpoints.length;

        while (low < high) {
            uint256 mid = (low + high) / 2;
            if (checkpoints[mid].fromBlock > blockNumber) high = mid;
            else low = mid + 1;
        }

        return high == 0 ? 0 : checkpoints[high - 1].votes;
    }

    function _requirePastBlock(uint256 blockNumber) internal view {
        if (blockNumber >= block.number) revert FutureLookup(blockNumber);
    }
}
