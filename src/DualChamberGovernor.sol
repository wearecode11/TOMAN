// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

interface ITOMANGovernanceToken {
    function balanceOf(address account) external view returns (uint256);
    function getPastVotes(address account, uint256 blockNumber) external view returns (uint256);
    function getPastTotalSupply(uint256 blockNumber) external view returns (uint256);
}

interface IHumanAssemblyVotes {
    function getPastVotes(address account, uint256 blockNumber) external view returns (uint256);
    function getPastMemberCount(uint256 blockNumber) external view returns (uint256);
}

interface IIdentityMembership {
    function isVerified(address wallet) external view returns (bool);
}

interface ITomanTimelock {
    function getMinDelay() external view returns (uint256);
    function getTimestamp(bytes32 id) external view returns (uint256);
    function hashOperationBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt
    ) external pure returns (bytes32);
    function scheduleBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt,
        uint256 delay
    ) external;
    function executeBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt
    ) external payable;
    function cancel(bytes32 id) external;
    function isOperationDone(bytes32 id) external view returns (bool);
}

/// @title DualChamberGovernor
/// @notice A proposal passes only if the TOMAN-weighted chamber AND verified-human chamber pass.
/// @dev This first governance release applies a 2/3 supermajority in both chambers to every proposal.
contract DualChamberGovernor {
    uint256 public constant VOTING_PERIOD = 7 days;
    uint256 public constant TOKEN_QUORUM_BPS = 1_000; // 10% of historical token supply
    uint256 public constant HOLDER_QUORUM_BPS = 2_000; // 20% of historical verified members
    uint256 public constant SUPERMAJORITY_NUMERATOR = 2;
    uint256 public constant SUPERMAJORITY_DENOMINATOR = 3;
    uint256 public constant MAX_ACTIONS = 10;
    uint256 public constant MINIMUM_TIMELOCK_DELAY = 72 hours;

    enum ProposalState {
        Unknown,
        Active,
        Succeeded,
        Defeated,
        Queued,
        Executed,
        Cancelled
    }

    struct Proposal {
        address proposer;
        uint48 snapshotBlock;
        uint64 deadline;
        bool queued;
        bool executed;
        bool cancelled;
        bytes32 operationId;
        uint256 tokenAgainst;
        uint256 tokenFor;
        uint256 tokenAbstain;
        uint256 holderAgainst;
        uint256 holderFor;
        uint256 holderAbstain;
    }

    ITOMANGovernanceToken public immutable token;
    IIdentityMembership public immutable identityRegistry;
    IHumanAssemblyVotes public immutable holderAssembly;
    ITomanTimelock public immutable timelock;

    uint256 public proposalNonce;
    mapping(bytes32 proposalId => Proposal proposal) private _proposals;
    mapping(bytes32 proposalId => address[] targets) private _targets;
    mapping(bytes32 proposalId => uint256[] values) private _values;
    mapping(bytes32 proposalId => bytes[] calldatas) private _calldatas;
    mapping(bytes32 proposalId => mapping(address voter => bool voted)) public hasVotedToken;
    mapping(bytes32 proposalId => mapping(address voter => bool voted)) public hasVotedHolder;

    error ZeroAddress();
    error InvalidProposal();
    error NotEligibleProposer();
    error ProposalAlreadyExists(bytes32 proposalId);
    error ProposalNotFound(bytes32 proposalId);
    error ProposalNotActive(bytes32 proposalId);
    error ProposalStillActive(bytes32 proposalId);
    error ProposalNotSuccessful(bytes32 proposalId);
    error ProposalAlreadyQueued(bytes32 proposalId);
    error ProposalNotQueued(bytes32 proposalId);
    error ProposalAlreadyExecuted(bytes32 proposalId);
    error ProposalCancelled(bytes32 proposalId);
    error AlreadyVoted(bytes32 proposalId, address voter);
    error NoVotingPower(address voter);
    error NotVerifiedRepresentative(address representative);
    error InvalidSupport(uint8 support);
    error NotProposer();
    error TimelockDelayTooShort(uint256 actualDelay);

    event ProposalCreated(
        bytes32 indexed proposalId,
        address indexed proposer,
        uint256 snapshotBlock,
        uint256 deadline,
        bytes32 descriptionHash
    );
    event TokenVoteCast(
        bytes32 indexed proposalId,
        address indexed voter,
        uint8 support,
        uint256 weight
    );
    event HolderVoteCast(
        bytes32 indexed proposalId,
        address indexed representative,
        uint8 support,
        uint256 representedMembers
    );
    event ProposalQueued(bytes32 indexed proposalId, bytes32 indexed operationId, uint256 delay);
    event ProposalExecuted(bytes32 indexed proposalId);
    event ProposalCancelledEvent(bytes32 indexed proposalId);

    constructor(address tokenAddress, address identityRegistryAddress, address holderAssemblyAddress, address timelockAddress) {
        if (
            tokenAddress == address(0) || identityRegistryAddress == address(0)
                || holderAssemblyAddress == address(0) || timelockAddress == address(0)
        ) revert ZeroAddress();

        token = ITOMANGovernanceToken(tokenAddress);
        identityRegistry = IIdentityMembership(identityRegistryAddress);
        holderAssembly = IHumanAssemblyVotes(holderAssemblyAddress);
        timelock = ITomanTimelock(timelockAddress);

        uint256 delay = ITomanTimelock(timelockAddress).getMinDelay();
        if (delay < MINIMUM_TIMELOCK_DELAY) revert TimelockDelayTooShort(delay);
    }

    function propose(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        string calldata description
    ) external returns (bytes32 proposalId) {
        if (
            targets.length == 0 || targets.length > MAX_ACTIONS || targets.length != values.length
                || targets.length != calldatas.length || bytes(description).length == 0
        ) revert InvalidProposal();

        if (token.balanceOf(msg.sender) == 0 && !identityRegistry.isVerified(msg.sender)) {
            revert NotEligibleProposer();
        }

        uint256 currentBlock = block.number;
        if (currentBlock == 0 || currentBlock > type(uint48).max) revert InvalidProposal();
        uint256 nonce = ++proposalNonce;
        bytes32 descriptionHash = keccak256(bytes(description));
        proposalId = keccak256(
            abi.encode(targets, values, calldatas, descriptionHash, nonce, address(this), block.chainid)
        );

        Proposal storage proposal = _proposals[proposalId];
        if (proposal.proposer != address(0)) revert ProposalAlreadyExists(proposalId);

        proposal.proposer = msg.sender;
        proposal.snapshotBlock = uint48(currentBlock - 1);
        proposal.deadline = uint64(block.timestamp + VOTING_PERIOD);

        for (uint256 i = 0; i < targets.length; ++i) {
            if (targets[i] == address(0)) revert InvalidProposal();
            _targets[proposalId].push(targets[i]);
            _values[proposalId].push(values[i]);
            _calldatas[proposalId].push(calldatas[i]);
        }

        emit ProposalCreated(
            proposalId,
            msg.sender,
            proposal.snapshotBlock,
            proposal.deadline,
            descriptionHash
        );
    }

    function castTokenVote(bytes32 proposalId, uint8 support) external {
        Proposal storage proposal = _activeProposal(proposalId);
        if (support > 2) revert InvalidSupport(support);
        if (hasVotedToken[proposalId][msg.sender]) revert AlreadyVoted(proposalId, msg.sender);

        uint256 weight = token.getPastVotes(msg.sender, proposal.snapshotBlock);
        if (weight == 0) revert NoVotingPower(msg.sender);

        hasVotedToken[proposalId][msg.sender] = true;
        if (support == 0) proposal.tokenAgainst += weight;
        else if (support == 1) proposal.tokenFor += weight;
        else proposal.tokenAbstain += weight;

        emit TokenVoteCast(proposalId, msg.sender, support, weight);
    }

    /// @notice One representative may cast the aggregate weight delegated to them at the proposal snapshot.
    function castHolderVote(bytes32 proposalId, uint8 support) external {
        Proposal storage proposal = _activeProposal(proposalId);
        if (!identityRegistry.isVerified(msg.sender)) {
            revert NotVerifiedRepresentative(msg.sender);
        }
        if (support > 2) revert InvalidSupport(support);
        if (hasVotedHolder[proposalId][msg.sender]) revert AlreadyVoted(proposalId, msg.sender);

        uint256 weight = holderAssembly.getPastVotes(msg.sender, proposal.snapshotBlock);
        if (weight == 0) revert NoVotingPower(msg.sender);

        hasVotedHolder[proposalId][msg.sender] = true;
        if (support == 0) proposal.holderAgainst += weight;
        else if (support == 1) proposal.holderFor += weight;
        else proposal.holderAbstain += weight;

        emit HolderVoteCast(proposalId, msg.sender, support, weight);
    }

    function proposalSucceeded(bytes32 proposalId) public view returns (bool) {
        Proposal storage proposal = _proposal(proposalId);
        uint256 totalTokenSupply = token.getPastTotalSupply(proposal.snapshotBlock);
        uint256 totalMembers = holderAssembly.getPastMemberCount(proposal.snapshotBlock);

        uint256 tokenTurnout = proposal.tokenFor + proposal.tokenAgainst + proposal.tokenAbstain;
        uint256 holderTurnout = proposal.holderFor + proposal.holderAgainst + proposal.holderAbstain;

        uint256 requiredTokenQuorum = _mulBpsCeil(totalTokenSupply, TOKEN_QUORUM_BPS);
        uint256 requiredHolderQuorum = _mulBpsCeil(totalMembers, HOLDER_QUORUM_BPS);

        bool tokenQuorumReached = tokenTurnout >= requiredTokenQuorum && totalTokenSupply != 0;
        bool holderQuorumReached = holderTurnout >= requiredHolderQuorum && totalMembers != 0;

        bool tokenSupermajority = proposal.tokenFor > proposal.tokenAgainst
            && proposal.tokenFor >= _twoThirdsCeil(proposal.tokenFor + proposal.tokenAgainst);
        bool holderSupermajority = proposal.holderFor > proposal.holderAgainst
            && proposal.holderFor >= _twoThirdsCeil(proposal.holderFor + proposal.holderAgainst);

        return tokenQuorumReached && holderQuorumReached && tokenSupermajority && holderSupermajority;
    }

    function queue(bytes32 proposalId) external {
        Proposal storage proposal = _proposal(proposalId);
        if (proposal.cancelled) revert ProposalCancelled(proposalId);
        if (proposal.queued) revert ProposalAlreadyQueued(proposalId);
        if (proposal.executed) revert ProposalAlreadyExecuted(proposalId);
        if (block.timestamp <= proposal.deadline) revert ProposalStillActive(proposalId);
        if (!proposalSucceeded(proposalId)) revert ProposalNotSuccessful(proposalId);

        uint256 delay = timelock.getMinDelay();
        if (delay < MINIMUM_TIMELOCK_DELAY) revert TimelockDelayTooShort(delay);

        address[] storage targets = _targets[proposalId];
        uint256[] storage values = _values[proposalId];
        bytes[] storage calldatas = _calldatas[proposalId];

        proposal.operationId = timelock.hashOperationBatch(
            targets,
            values,
            calldatas,
            bytes32(0),
            proposalId
        );
        timelock.scheduleBatch(targets, values, calldatas, bytes32(0), proposalId, delay);
        proposal.queued = true;

        emit ProposalQueued(proposalId, proposal.operationId, delay);
    }

    function execute(bytes32 proposalId) external {
        Proposal storage proposal = _proposal(proposalId);
        if (proposal.cancelled) revert ProposalCancelled(proposalId);
        if (!proposal.queued) revert ProposalNotQueued(proposalId);
        if (proposal.executed) revert ProposalAlreadyExecuted(proposalId);

        timelock.executeBatch(
            _targets[proposalId],
            _values[proposalId],
            _calldatas[proposalId],
            bytes32(0),
            proposalId
        );
        proposal.executed = true;
        emit ProposalExecuted(proposalId);
    }

    function cancelProposal(bytes32 proposalId) external {
        Proposal storage proposal = _proposal(proposalId);
        if (msg.sender != proposal.proposer) revert NotProposer();
        if (proposal.executed) revert ProposalAlreadyExecuted(proposalId);
        if (proposal.cancelled) revert ProposalCancelled(proposalId);

        if (proposal.queued) timelock.cancel(proposal.operationId);
        proposal.cancelled = true;
        emit ProposalCancelledEvent(proposalId);
    }

    function state(bytes32 proposalId) external view returns (ProposalState) {
        Proposal storage proposal = _proposals[proposalId];
        if (proposal.proposer == address(0)) return ProposalState.Unknown;
        if (proposal.cancelled) return ProposalState.Cancelled;
        if (proposal.executed || (proposal.queued && timelock.isOperationDone(proposal.operationId))) {
            return ProposalState.Executed;
        }
        if (proposal.queued) return ProposalState.Queued;
        if (block.timestamp <= proposal.deadline) return ProposalState.Active;
        return proposalSucceeded(proposalId) ? ProposalState.Succeeded : ProposalState.Defeated;
    }

    function proposalSnapshot(bytes32 proposalId) external view returns (uint256) {
        return _proposal(proposalId).snapshotBlock;
    }

    function proposalDeadline(bytes32 proposalId) external view returns (uint256) {
        return _proposal(proposalId).deadline;
    }

    function proposalProposer(bytes32 proposalId) external view returns (address) {
        return _proposal(proposalId).proposer;
    }

    function proposalOperationId(bytes32 proposalId) external view returns (bytes32) {
        return _proposal(proposalId).operationId;
    }

    function proposalVotes(bytes32 proposalId)
        external
        view
        returns (
            uint256 tokenAgainst,
            uint256 tokenFor,
            uint256 tokenAbstain,
            uint256 holderAgainst,
            uint256 holderFor,
            uint256 holderAbstain
        )
    {
        Proposal storage proposal = _proposal(proposalId);
        return (
            proposal.tokenAgainst,
            proposal.tokenFor,
            proposal.tokenAbstain,
            proposal.holderAgainst,
            proposal.holderFor,
            proposal.holderAbstain
        );
    }

    function proposalActions(bytes32 proposalId)
        external
        view
        returns (address[] memory targets, uint256[] memory values, bytes[] memory calldatas)
    {
        _proposal(proposalId);
        return (_targets[proposalId], _values[proposalId], _calldatas[proposalId]);
    }

    function _mulBpsCeil(uint256 value, uint256 bps) internal pure returns (uint256) {
        uint256 quotient = value / 10_000;
        uint256 remainder = value % 10_000;
        uint256 whole = quotient * bps;
        uint256 fractionalNumerator = remainder * bps;
        uint256 fractional = fractionalNumerator / 10_000;
        if (fractionalNumerator % 10_000 != 0) fractional += 1;
        return whole + fractional;
    }

    function _twoThirdsCeil(uint256 value) internal pure returns (uint256) {
        uint256 quotient = value / SUPERMAJORITY_DENOMINATOR;
        uint256 remainder = value % SUPERMAJORITY_DENOMINATOR;
        uint256 whole = quotient * SUPERMAJORITY_NUMERATOR;
        uint256 fractionalNumerator = remainder * SUPERMAJORITY_NUMERATOR;
        uint256 fractional = fractionalNumerator / SUPERMAJORITY_DENOMINATOR;
        if (fractionalNumerator % SUPERMAJORITY_DENOMINATOR != 0) fractional += 1;
        return whole + fractional;
    }

    function _activeProposal(bytes32 proposalId) internal view returns (Proposal storage proposal) {
        proposal = _proposal(proposalId);
        if (proposal.cancelled) revert ProposalCancelled(proposalId);
        if (proposal.queued) revert ProposalNotActive(proposalId);
        if (proposal.executed) revert ProposalAlreadyExecuted(proposalId);
        if (block.timestamp > proposal.deadline) revert ProposalNotActive(proposalId);
    }

    function _proposal(bytes32 proposalId) internal view returns (Proposal storage proposal) {
        proposal = _proposals[proposalId];
        if (proposal.proposer == address(0)) revert ProposalNotFound(proposalId);
    }
}
