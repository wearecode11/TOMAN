// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {TomanMarketRegistry} from "./TomanMarketRegistry.sol";
import {IDotOneV3PositionManager} from "./interfaces/IDotOneV3PositionManager.sol";
import {IDotOneV3Pool} from "./interfaces/IDotOneV3Pool.sol";

/// @title TomanGovernedLiquidityVault
/// @notice Holds DotOneSwap V3 position NFTs for TOMAN markets under the dual-chamber Timelock.
/// @dev There is deliberately no public NFT transfer, arbitrary call, token sweep, or operator withdrawal path.
contract TomanGovernedLiquidityVault is IERC721Receiver {
    using SafeERC20 for IERC20;

    uint256 public constant DOTONE_CHAIN_ID = 505;
    uint64 public constant MAX_DEADLINE_WINDOW = 15 minutes;
    uint256 public constant BPS_DENOMINATOR = 10_000;

    address public immutable governanceTimelock;
    TomanMarketRegistry public immutable marketRegistry;
    IDotOneV3PositionManager public immutable positionManager;

    mapping(uint256 tokenId => bool managed) public managedPositions;
    mapping(uint256 tokenId => address quoteAsset) public positionQuoteAsset;

    error WrongChain(uint256 actualChainId);
    error ZeroAddress();
    error ExternalContractHasNoCode(address target);
    error UnauthorizedGovernance(address caller);
    error UnauthorizedPositionManager(address caller);
    error UnsupportedMarket(address token0, address token1, uint24 fee);
    error InvalidTickRange(int24 tickLower, int24 tickUpper, int24 tickSpacing);
    error InvalidDeadline(uint256 deadline);
    error InvalidPoolAddress(address expectedPool, address actualPool);
    error PoolPriceOutsideGovernedRange(uint160 actualSqrtPriceX96, uint160 referenceSqrtPriceX96, uint16 maxDeviationBps);
    error InvalidPosition(uint256 tokenId);
    error PositionNotOwnedByVault(uint256 tokenId);
    error PositionTokenMismatch(uint256 tokenId);
    error PositionAlreadyManaged(uint256 tokenId);

    event LiquidityPositionCreated(
        uint256 indexed tokenId,
        address indexed quoteAsset,
        address indexed pool,
        uint24 fee,
        int24 tickLower,
        int24 tickUpper,
        uint128 liquidity,
        uint256 amount0,
        uint256 amount1,
        uint64 oracleObservedAt
    );
    event LiquidityIncreased(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    event LiquidityDecreased(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
    event FeesCollected(uint256 indexed tokenId, address indexed treasury, uint256 amount0, uint256 amount1);
    event LiquidityPositionClosed(uint256 indexed tokenId, address indexed quoteAsset);
    event ExistingPositionAdopted(uint256 indexed tokenId, address indexed quoteAsset);

    modifier onlyGovernance() {
        if (msg.sender != governanceTimelock) revert UnauthorizedGovernance(msg.sender);
        _;
    }

    constructor(address governanceTimelock_, address marketRegistry_, address positionManager_) {
        if (block.chainid != DOTONE_CHAIN_ID) revert WrongChain(block.chainid);
        if (
            governanceTimelock_ == address(0) ||
            marketRegistry_ == address(0) ||
            positionManager_ == address(0)
        ) revert ZeroAddress();
        if (marketRegistry_.code.length == 0) revert ExternalContractHasNoCode(marketRegistry_);
        if (positionManager_.code.length == 0) revert ExternalContractHasNoCode(positionManager_);

        TomanMarketRegistry registry = TomanMarketRegistry(marketRegistry_);
        if (address(registry.positionManager()) != positionManager_) {
            revert InvalidPoolAddress(address(registry.positionManager()), positionManager_);
        }

        governanceTimelock = governanceTimelock_;
        marketRegistry = registry;
        positionManager = IDotOneV3PositionManager(positionManager_);
    }

    /// @notice Accept only V3 position NFTs from the configured official position manager.
    function onERC721Received(address, address, uint256, bytes calldata)
        external
        view
        returns (bytes4)
    {
        if (msg.sender != address(positionManager)) revert UnauthorizedPositionManager(msg.sender);
        return IERC721Receiver.onERC721Received.selector;
    }

    /// @notice Create/initialize a TOMAN quote pool if needed, then mint its position NFT into this vault.
    /// @dev The reference sqrt price and permitted deviation are pre-approved through the Timelock in MarketRegistry.
    function createPosition(
        address quoteAsset,
        uint24 fee,
        int24 tickLower,
        int24 tickUpper,
        uint256 amount0Desired,
        uint256 amount1Desired,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    )
        external
        onlyGovernance
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1, address pool)
    {
        _checkDeadline(deadline);

        address toman = marketRegistry.tomanToken();
        address token0 = toman < quoteAsset ? toman : quoteAsset;
        address token1 = toman < quoteAsset ? quoteAsset : toman;
        if (!marketRegistry.isSupportedMarket(token0, token1, fee)) {
            revert UnsupportedMarket(token0, token1, fee);
        }

        int24 spacing = marketRegistry.tickSpacing(fee);
        if (
            tickLower >= tickUpper ||
            tickLower % spacing != 0 ||
            tickUpper % spacing != 0
        ) revert InvalidTickRange(tickLower, tickUpper, spacing);

        // The current reference is read from the freshness-checked on-chain price oracle at execution time.
        (uint160 referenceSqrtPriceX96, uint16 maxDeviationBps, uint64 oracleObservedAt) =
            marketRegistry.getCurrentMarketPrice(quoteAsset);

        pool = positionManager.createAndInitializePoolIfNecessary(
            token0,
            token1,
            fee,
            referenceSqrtPriceX96
        );

        address expectedPool = marketRegistry.v3Factory().getPool(token0, token1, fee);
        if (pool == address(0) || pool != expectedPool || pool.code.length == 0) {
            revert InvalidPoolAddress(expectedPool, pool);
        }

        (uint160 actualSqrtPriceX96,,,,,,) = IDotOneV3Pool(pool).slot0();
        _checkSqrtPrice(actualSqrtPriceX96, referenceSqrtPriceX96, maxDeviationBps);

        IERC20(token0).forceApprove(address(positionManager), amount0Desired);
        IERC20(token1).forceApprove(address(positionManager), amount1Desired);

        (tokenId, liquidity, amount0, amount1) = positionManager.mint(
            IDotOneV3PositionManager.MintParams({
                token0: token0,
                token1: token1,
                fee: fee,
                tickLower: tickLower,
                tickUpper: tickUpper,
                amount0Desired: amount0Desired,
                amount1Desired: amount1Desired,
                amount0Min: amount0Min,
                amount1Min: amount1Min,
                recipient: address(this),
                deadline: deadline
            })
        );

        IERC20(token0).forceApprove(address(positionManager), 0);
        IERC20(token1).forceApprove(address(positionManager), 0);

        if (positionManager.ownerOf(tokenId) != address(this)) revert PositionNotOwnedByVault(tokenId);
        managedPositions[tokenId] = true;
        positionQuoteAsset[tokenId] = quoteAsset;

        emit LiquidityPositionCreated(
            tokenId,
            quoteAsset,
            pool,
            fee,
            tickLower,
            tickUpper,
            liquidity,
            amount0,
            amount1,
            oracleObservedAt
        );
    }

    /// @notice Add liquidity to an existing governed position, only while its market remains enabled.
    function increaseLiquidity(
        uint256 tokenId,
        uint256 amount0Desired,
        uint256 amount1Desired,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    ) external onlyGovernance returns (uint128 liquidity, uint256 amount0, uint256 amount1) {
        _checkManagedPosition(tokenId);
        _checkDeadline(deadline);

        (address token0, address token1, uint24 fee, uint128 currentLiquidity) =
            _positionState(tokenId);
        if (!marketRegistry.isSupportedMarket(token0, token1, fee)) {
            revert UnsupportedMarket(token0, token1, fee);
        }
        if (currentLiquidity == 0 && amount0Desired == 0 && amount1Desired == 0) {
            revert InvalidPosition(tokenId);
        }
        // Adding exposure is permitted only while the live market price still agrees with
        // the latest freshness-checked oracle reference. Exits remain available if a market is disabled.
        _checkLivePositionPrice(tokenId, token0, token1, fee);

        IERC20(token0).forceApprove(address(positionManager), amount0Desired);
        IERC20(token1).forceApprove(address(positionManager), amount1Desired);

        (liquidity, amount0, amount1) = positionManager.increaseLiquidity(
            IDotOneV3PositionManager.IncreaseLiquidityParams({
                tokenId: tokenId,
                amount0Desired: amount0Desired,
                amount1Desired: amount1Desired,
                amount0Min: amount0Min,
                amount1Min: amount1Min,
                deadline: deadline
            })
        );

        IERC20(token0).forceApprove(address(positionManager), 0);
        IERC20(token1).forceApprove(address(positionManager), 0);

        emit LiquidityIncreased(tokenId, liquidity, amount0, amount1);
    }

    /// @notice Decrease liquidity; proceeds remain owed to the position until collected to the Timelock.
    function decreaseLiquidity(
        uint256 tokenId,
        uint128 liquidity,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    ) external onlyGovernance returns (uint256 amount0, uint256 amount1) {
        _checkManagedPosition(tokenId);
        _checkDeadline(deadline);

        (address positionToken0, address positionToken1, uint24 positionFee, uint128 currentLiquidity) =
            _positionState(tokenId);
        positionToken0;
        positionToken1;
        positionFee;
        if (liquidity == 0 || liquidity > currentLiquidity) revert InvalidPosition(tokenId);

        (amount0, amount1) = positionManager.decreaseLiquidity(
            IDotOneV3PositionManager.DecreaseLiquidityParams({
                tokenId: tokenId,
                liquidity: liquidity,
                amount0Min: amount0Min,
                amount1Min: amount1Min,
                deadline: deadline
            })
        );

        emit LiquidityDecreased(tokenId, liquidity, amount0, amount1);
    }

    /// @notice Collect fees/proceeds only to the governance Timelock, never to an operator wallet.
    function collectFees(uint256 tokenId, uint128 amount0Max, uint128 amount1Max)
        external
        onlyGovernance
        returns (uint256 amount0, uint256 amount1)
    {
        _checkManagedPosition(tokenId);
        (amount0, amount1) = positionManager.collect(
            IDotOneV3PositionManager.CollectParams({
                tokenId: tokenId,
                recipient: governanceTimelock,
                amount0Max: amount0Max,
                amount1Max: amount1Max
            })
        );
        emit FeesCollected(tokenId, governanceTimelock, amount0, amount1);
    }

    /// @notice Fully unwind a position, send all principal/fees to Timelock, and burn the empty NFT.
    function closePosition(
        uint256 tokenId,
        uint256 amount0Min,
        uint256 amount1Min,
        uint256 deadline
    ) external onlyGovernance returns (uint256 collected0, uint256 collected1) {
        _checkManagedPosition(tokenId);
        _checkDeadline(deadline);

        (address positionToken0, address positionToken1, uint24 positionFee, uint128 liquidity) =
            _positionState(tokenId);
        positionToken0;
        positionToken1;
        positionFee;

        if (liquidity > 0) {
            positionManager.decreaseLiquidity(
                IDotOneV3PositionManager.DecreaseLiquidityParams({
                    tokenId: tokenId,
                    liquidity: liquidity,
                    amount0Min: amount0Min,
                    amount1Min: amount1Min,
                    deadline: deadline
                })
            );
        }

        (collected0, collected1) = positionManager.collect(
            IDotOneV3PositionManager.CollectParams({
                tokenId: tokenId,
                recipient: governanceTimelock,
                amount0Max: type(uint128).max,
                amount1Max: type(uint128).max
            })
        );

        positionManager.burn(tokenId);
        address quoteAsset = positionQuoteAsset[tokenId];
        delete managedPositions[tokenId];
        delete positionQuoteAsset[tokenId];

        emit FeesCollected(tokenId, governanceTimelock, collected0, collected1);
        emit LiquidityPositionClosed(tokenId, quoteAsset);

    }

    /// @notice Adopt an existing position only after governance has transferred its NFT into this vault.
    function adoptPosition(uint256 tokenId) external onlyGovernance {
        if (managedPositions[tokenId]) revert PositionAlreadyManaged(tokenId);
        if (positionManager.ownerOf(tokenId) != address(this)) revert PositionNotOwnedByVault(tokenId);

        (address token0, address token1, uint24 positionFee, uint128 positionLiquidity) =
            _positionState(tokenId);
        positionFee;
        positionLiquidity;
        address toman = marketRegistry.tomanToken();
        address quoteAsset = token0 == toman ? token1 : (token1 == toman ? token0 : address(0));
        if (quoteAsset == address(0) || !marketRegistry.isKnownQuoteAsset(quoteAsset)) {
            revert PositionTokenMismatch(tokenId);
        }

        managedPositions[tokenId] = true;
        positionQuoteAsset[tokenId] = quoteAsset;
        emit ExistingPositionAdopted(tokenId, quoteAsset);
    }

    function _positionState(uint256 tokenId)
        private
        view
        returns (address token0, address token1, uint24 fee, uint128 liquidity)
    {
        uint96 ignoredNonce;
        address ignoredOperator;
        int24 ignoredTickLower;
        int24 ignoredTickUpper;
        uint256 ignoredFeeGrowth0;
        uint256 ignoredFeeGrowth1;
        uint128 ignoredTokensOwed0;
        uint128 ignoredTokensOwed1;

        (
            ignoredNonce,
            ignoredOperator,
            token0,
            token1,
            fee,
            ignoredTickLower,
            ignoredTickUpper,
            liquidity,
            ignoredFeeGrowth0,
            ignoredFeeGrowth1,
            ignoredTokensOwed0,
            ignoredTokensOwed1
        ) = positionManager.positions(tokenId);

        ignoredNonce;
        ignoredOperator;
        ignoredTickLower;
        ignoredTickUpper;
        ignoredFeeGrowth0;
        ignoredFeeGrowth1;
        ignoredTokensOwed0;
        ignoredTokensOwed1;
    }

    function _checkLivePositionPrice(
        uint256 tokenId,
        address token0,
        address token1,
        uint24 fee
    ) private view {
        address quoteAsset = positionQuoteAsset[tokenId];
        (uint160 referenceSqrtPriceX96, uint16 maxDeviationBps,) =
            marketRegistry.getCurrentMarketPrice(quoteAsset);

        address pool = marketRegistry.v3Factory().getPool(token0, token1, fee);
        if (pool == address(0) || pool.code.length == 0) {
            revert InvalidPoolAddress(pool, pool);
        }
        (uint160 actualSqrtPriceX96,,,,,,) = IDotOneV3Pool(pool).slot0();
        _checkSqrtPrice(actualSqrtPriceX96, referenceSqrtPriceX96, maxDeviationBps);
    }

    function _checkManagedPosition(uint256 tokenId) private view {
        if (!managedPositions[tokenId]) revert InvalidPosition(tokenId);
        if (positionManager.ownerOf(tokenId) != address(this)) revert PositionNotOwnedByVault(tokenId);
    }

    function _checkDeadline(uint256 deadline) private view {
        if (
            deadline < block.timestamp ||
            deadline > block.timestamp + MAX_DEADLINE_WINDOW
        ) revert InvalidDeadline(deadline);
    }

    function _checkSqrtPrice(
        uint160 actualSqrtPriceX96,
        uint160 referenceSqrtPriceX96,
        uint16 maxDeviationBps
    ) private pure {
        // A V3 pool stores sqrt(price) in Q96. Compare the squared price ratio,
        // not the linear sqrt ratio, so BPS means actual price deviation.
        uint256 q96 = uint256(1) << 96;
        uint256 q192 = uint256(1) << 192;
        uint256 upperFactorX96 = Math.sqrt(
            Math.mulDiv(BPS_DENOMINATOR + maxDeviationBps, q192, BPS_DENOMINATOR)
        );
        uint256 lowerFactorX96 = Math.sqrt(
            Math.mulDiv(BPS_DENOMINATOR - maxDeviationBps, q192, BPS_DENOMINATOR)
        );

        uint256 upperBound = Math.mulDiv(referenceSqrtPriceX96, upperFactorX96, q96);
        uint256 lowerBound = Math.mulDiv(referenceSqrtPriceX96, lowerFactorX96, q96);
        if (actualSqrtPriceX96 < lowerBound || actualSqrtPriceX96 > upperBound) {
            revert PoolPriceOutsideGovernedRange(
                actualSqrtPriceX96,
                referenceSqrtPriceX96,
                maxDeviationBps
            );
        }
    }
}
