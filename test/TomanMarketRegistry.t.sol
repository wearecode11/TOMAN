// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";

import {TomanMarketRegistry} from "../src/markets/TomanMarketRegistry.sol";
import {TomanGovernedLiquidityVault} from "../src/markets/TomanGovernedLiquidityVault.sol";
import {ITomanMarketPriceOracle} from "../src/markets/interfaces/ITomanMarketPriceOracle.sol";
import {IDotOneV3PositionManager} from "../src/markets/interfaces/IDotOneV3PositionManager.sol";

contract MockTomanMarketPriceOracle is ITomanMarketPriceOracle {
    mapping(bytes32 => uint256) public prices;
    mapping(bytes32 => uint64) public observedAt;
    mapping(bytes32 => bool) public stale;

    error MockPriceUnavailable(bytes32 pairId);

    function setPrice(bytes32 pairId, uint256 priceWad, uint64 timestamp) external {
        prices[pairId] = priceWad;
        observedAt[pairId] = timestamp;
        stale[pairId] = false;
    }

    function setStale(bytes32 pairId, bool isStale) external {
        stale[pairId] = isStale;
    }

    function getPrice(bytes32 pairId) external view returns (uint256 priceWad, uint64 timestamp) {
        if (stale[pairId] || prices[pairId] == 0) revert MockPriceUnavailable(pairId);
        return (prices[pairId], observedAt[pairId]);
    }
}

contract MockMarketERC20 {
    string public name;
    string public symbol;
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) {
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setDecimals(uint8 nextDecimals) external {
        decimals = nextDecimals;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockMarketPool {
    uint160 public sqrtPriceX96 = uint160(1 << 96);

    function setSqrtPrice(uint160 value) external {
        sqrtPriceX96 = value;
    }

    function slot0()
        external
        view
        returns (uint160, int24, uint16, uint16, uint16, uint8, bool)
    {
        return (sqrtPriceX96, 0, 0, 1, 1, 0, true);
    }
}

contract MockMarketFactory {
    mapping(uint24 => int24) public feeAmountTickSpacing;
    mapping(address => mapping(address => mapping(uint24 => address))) private _pools;

    function setFee(uint24 fee, int24 spacing) external {
        feeAmountTickSpacing[fee] = spacing;
    }

    function setPool(address tokenA, address tokenB, uint24 fee, address pool) external {
        _pools[tokenA][tokenB][fee] = pool;
        _pools[tokenB][tokenA][fee] = pool;
    }

    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address) {
        return _pools[tokenA][tokenB][fee];
    }
}

contract MockMarketRouter {
    address public immutable factory;
    address public immutable WETH9;

    constructor(address factory_, address wrapper_) {
        factory = factory_;
        WETH9 = wrapper_;
    }
}

contract MockMarketPositionManager {
    address public immutable factory;
    address public immutable WETH9;
    address public immutable pool;
    uint256 public nextTokenId = 1;

    mapping(uint256 => address) private _owners;
    mapping(uint256 => address) private _token0;
    mapping(uint256 => address) private _token1;
    mapping(uint256 => uint24) private _fee;
    mapping(uint256 => int24) private _tickLower;
    mapping(uint256 => int24) private _tickUpper;
    mapping(uint256 => uint128) private _liquidity;
    mapping(uint256 => uint256) private _positionAmount0;
    mapping(uint256 => uint256) private _positionAmount1;
    mapping(uint256 => uint256) private _tokensOwed0;
    mapping(uint256 => uint256) private _tokensOwed1;

    constructor(address factory_, address pool_, address wrapper_) {
        factory = factory_;
        WETH9 = wrapper_;
        pool = pool_;
    }

    function ownerOf(uint256 tokenId) external view returns (address) {
        require(_owners[tokenId] != address(0), "ERC721: invalid token ID");
        return _owners[tokenId];
    }

    function createAndInitializePoolIfNecessary(address, address, uint24, uint160)
        external
        view
        returns (address)
    {
        return pool;
    }

    function mint(IDotOneV3PositionManager.MintParams calldata params)
        external
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        require(params.deadline >= block.timestamp, "expired");
        IERC20(params.token0).transferFrom(msg.sender, address(this), params.amount0Desired);
        IERC20(params.token1).transferFrom(msg.sender, address(this), params.amount1Desired);

        tokenId = nextTokenId++;
        liquidity = uint128(params.amount0Desired + params.amount1Desired);
        amount0 = params.amount0Desired;
        amount1 = params.amount1Desired;
        _owners[tokenId] = params.recipient;
        _token0[tokenId] = params.token0;
        _token1[tokenId] = params.token1;
        _fee[tokenId] = params.fee;
        _tickLower[tokenId] = params.tickLower;
        _tickUpper[tokenId] = params.tickUpper;
        _liquidity[tokenId] = liquidity;
        _positionAmount0[tokenId] = amount0;
        _positionAmount1[tokenId] = amount1;

        IERC721Receiver(params.recipient).onERC721Received(msg.sender, address(0), tokenId, "");
    }

    function increaseLiquidity(IDotOneV3PositionManager.IncreaseLiquidityParams calldata params)
        external
        returns (uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        require(_owners[params.tokenId] == msg.sender, "not position owner");
        IERC20(_token0[params.tokenId]).transferFrom(msg.sender, address(this), params.amount0Desired);
        IERC20(_token1[params.tokenId]).transferFrom(msg.sender, address(this), params.amount1Desired);
        liquidity = uint128(params.amount0Desired + params.amount1Desired);
        amount0 = params.amount0Desired;
        amount1 = params.amount1Desired;
        _liquidity[params.tokenId] += liquidity;
        _positionAmount0[params.tokenId] += amount0;
        _positionAmount1[params.tokenId] += amount1;
    }

    function decreaseLiquidity(IDotOneV3PositionManager.DecreaseLiquidityParams calldata params)
        external
        returns (uint256 amount0, uint256 amount1)
    {
        require(_owners[params.tokenId] == msg.sender, "not position owner");
        uint128 currentLiquidity = _liquidity[params.tokenId];
        require(params.liquidity > 0 && params.liquidity <= currentLiquidity, "invalid liquidity");
        amount0 = _positionAmount0[params.tokenId] * params.liquidity / currentLiquidity;
        amount1 = _positionAmount1[params.tokenId] * params.liquidity / currentLiquidity;
        require(amount0 >= params.amount0Min && amount1 >= params.amount1Min, "slippage");
        _liquidity[params.tokenId] = currentLiquidity - params.liquidity;
        _positionAmount0[params.tokenId] -= amount0;
        _positionAmount1[params.tokenId] -= amount1;
        _tokensOwed0[params.tokenId] += amount0;
        _tokensOwed1[params.tokenId] += amount1;
    }

    function collect(IDotOneV3PositionManager.CollectParams calldata params)
        external
        returns (uint256 amount0, uint256 amount1)
    {
        require(_owners[params.tokenId] == msg.sender, "not position owner");
        amount0 = _tokensOwed0[params.tokenId] > params.amount0Max
            ? params.amount0Max
            : _tokensOwed0[params.tokenId];
        amount1 = _tokensOwed1[params.tokenId] > params.amount1Max
            ? params.amount1Max
            : _tokensOwed1[params.tokenId];
        _tokensOwed0[params.tokenId] -= amount0;
        _tokensOwed1[params.tokenId] -= amount1;
        IERC20(_token0[params.tokenId]).transfer(params.recipient, amount0);
        IERC20(_token1[params.tokenId]).transfer(params.recipient, amount1);
    }

    function burn(uint256 tokenId) external {
        require(_owners[tokenId] == msg.sender, "not position owner");
        require(
            _liquidity[tokenId] == 0 &&
            _tokensOwed0[tokenId] == 0 &&
            _tokensOwed1[tokenId] == 0,
            "position not cleared"
        );
        delete _owners[tokenId];
        delete _token0[tokenId];
        delete _token1[tokenId];
        delete _fee[tokenId];
        delete _tickLower[tokenId];
        delete _tickUpper[tokenId];
        delete _liquidity[tokenId];
        delete _positionAmount0[tokenId];
        delete _positionAmount1[tokenId];
        delete _tokensOwed0[tokenId];
        delete _tokensOwed1[tokenId];
    }

    function positions(uint256 tokenId)
        external
        view
        returns (
            uint96,
            address,
            address,
            address,
            uint24,
            int24,
            int24,
            uint128,
            uint256,
            uint256,
            uint128,
            uint128
        )
    {
        require(_owners[tokenId] != address(0), "invalid token");
        return (
            0,
            address(0),
            _token0[tokenId],
            _token1[tokenId],
            _fee[tokenId],
            _tickLower[tokenId],
            _tickUpper[tokenId],
            _liquidity[tokenId],
            0,
            0,
            0,
            0
        );
    }
}

contract TomanMarketRegistryTest is Test {
    uint256 internal constant CHAIN_ID = 505;

    MockMarketERC20 internal toman;
    MockMarketERC20 internal usdt;
    MockMarketERC20 internal wrappedDoto;
    MockMarketFactory internal factory;
    MockMarketRouter internal router;
    MockMarketPositionManager internal manager;
    MockMarketPool internal pool;
    TomanMarketRegistry internal registry;
    TomanGovernedLiquidityVault internal vault;
    MockTomanMarketPriceOracle internal priceOracle;

    function setUp() public {
        vm.chainId(CHAIN_ID);

        toman = new MockMarketERC20("Iranian Toman", "TOMAN", 18);
        usdt = new MockMarketERC20("USD Tether", "USDT", 6);
        wrappedDoto = new MockMarketERC20("Wrapped DOTO", "WDOTO", 18);
        factory = new MockMarketFactory();
        factory.setFee(500, 10);
        factory.setFee(3_000, 60);
        factory.setFee(10_000, 200);
        pool = new MockMarketPool();
        priceOracle = new MockTomanMarketPriceOracle();
        priceOracle.setPrice(keccak256("IRR_PER_USDT"), 1e24, uint64(block.timestamp));
        priceOracle.setPrice(keccak256("IRR_PER_DAI"), 1e24, uint64(block.timestamp));
        priceOracle.setPrice(keccak256("USDT_PER_DOTO"), 1e18, uint64(block.timestamp));

        manager = new MockMarketPositionManager(address(factory), address(pool), address(wrappedDoto));
        router = new MockMarketRouter(address(factory), address(wrappedDoto));

        factory.setPool(address(toman), address(usdt), 500, address(pool));

        registry = new TomanMarketRegistry(
            address(this),
            address(toman),
            address(factory),
            address(manager),
            address(router),
            address(priceOracle)
        );
        registry.setFeeTierEnabled(500, true);

        registry.configureQuoteAsset(
            TomanMarketRegistry.QuoteAssetKind.USDT,
            address(usdt),
            address(usdt).codehash
        );
        registry.setMarketPricePolicy(
            TomanMarketRegistry.QuoteAssetKind.USDT,
            500
        );
        registry.setQuoteAssetEnabled(TomanMarketRegistry.QuoteAssetKind.USDT, true);
        (uint160 initialSqrtPriceX96,,) = registry.getCurrentMarketPrice(address(usdt));
        pool.setSqrtPrice(initialSqrtPriceX96);

        vault = new TomanGovernedLiquidityVault(address(this), address(registry), address(manager));
    }

    function testOfficialFactoryLinkagesAndFeeTiersAreCached() public view {
        assertEq(address(registry.v3Factory()), address(factory));
        assertEq(address(registry.positionManager()), address(manager));
        assertEq(address(registry.swapRouter()), address(router));
        assertTrue(registry.feeTierEnabled(500));
        assertFalse(registry.feeTierEnabled(3_000));
        assertFalse(registry.feeTierEnabled(10_000));
        assertEq(registry.factoryFeeTickSpacing(500), 10);
        assertEq(registry.factoryFeeTickSpacing(3_000), 60);
        assertEq(registry.factoryFeeTickSpacing(10_000), 200);
        assertEq(registry.tickSpacing(500), 10);
    }

    function testMarketMustBeTomanAndEnabledQuoteAssetAndFee() public view {
        assertTrue(registry.isSupportedMarket(address(toman), address(usdt), 500));
        assertTrue(registry.isSupportedMarket(address(usdt), address(toman), 500));
        assertFalse(registry.isSupportedMarket(address(toman), address(usdt), 3_000));
        assertFalse(registry.isSupportedMarket(address(toman), address(usdt), 10_000));
        assertFalse(registry.isSupportedMarket(address(toman), address(usdt), 2_500));
        assertFalse(registry.isSupportedMarket(address(usdt), address(0xBEEF), 500));
    }

    function testFactoryFeeTiersAreDiscoveredButDisabledByDefault() public {
        TomanMarketRegistry freshRegistry = new TomanMarketRegistry(
            address(this),
            address(toman),
            address(factory),
            address(manager),
            address(router),
            address(priceOracle)
        );

        assertEq(freshRegistry.factoryFeeTickSpacing(500), 10);
        assertEq(freshRegistry.factoryFeeTickSpacing(3_000), 60);
        assertEq(freshRegistry.factoryFeeTickSpacing(10_000), 200);
        assertFalse(freshRegistry.feeTierEnabled(500));
        assertFalse(freshRegistry.feeTierEnabled(3_000));
        assertFalse(freshRegistry.feeTierEnabled(10_000));
    }

    function testQuoteAssetDecimalsDriftDisablesMarketAndReenableFails() public {
        usdt.setDecimals(18);
        assertFalse(registry.isSupportedMarket(address(toman), address(usdt), 500));

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.QuoteAssetDecimalsChanged.selector,
                address(usdt),
                6,
                18
            )
        );
        registry.setQuoteAssetEnabled(TomanMarketRegistry.QuoteAssetKind.USDT, true);
    }

    function testRegistryPinsMatchingV3WrappedNativeToken() public view {
        assertEq(registry.wrappedNativeToken(), address(wrappedDoto));
    }

    function testPositionManagerAndRouterMustAgreeOnWrappedNativeToken() public {
        MockMarketERC20 otherWrapper = new MockMarketERC20("Other Wrapped DOTO", "OWDOTO", 18);
        MockMarketRouter mismatchedRouter =
            new MockMarketRouter(address(factory), address(otherWrapper));

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.ExternalWrappedNativeMismatch.selector,
                address(wrappedDoto),
                address(otherWrapper)
            )
        );
        new TomanMarketRegistry(
            address(this),
            address(toman),
            address(factory),
            address(manager),
            address(mismatchedRouter),
            address(priceOracle)
        );
    }

    function testFactoryAddressCannotMasqueradeAsWrappedNativeToken() public {
        MockMarketPositionManager badManager =
            new MockMarketPositionManager(address(factory), address(pool), address(factory));
        MockMarketRouter badRouter =
            new MockMarketRouter(address(factory), address(factory));

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.InvalidWrappedNativeToken.selector,
                address(factory)
            )
        );
        new TomanMarketRegistry(
            address(this),
            address(toman),
            address(factory),
            address(badManager),
            address(badRouter),
            address(priceOracle)
        );
    }

    function testWDOTOQuoteAssetMustUseTheOfficialV3PeripheryWrapper() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.InvalidQuoteAsset.selector,
                address(usdt)
            )
        );
        registry.configureQuoteAsset(
            TomanMarketRegistry.QuoteAssetKind.WDOTO,
            address(usdt),
            address(usdt).codehash
        );

        registry.configureQuoteAsset(
            TomanMarketRegistry.QuoteAssetKind.WDOTO,
            address(wrappedDoto),
            address(wrappedDoto).codehash
        );
        (address configured, bytes32 codeHash, uint8 decimals, bool enabled) =
            registry.quoteAsset(TomanMarketRegistry.QuoteAssetKind.WDOTO);
        assertEq(configured, address(wrappedDoto));
        assertEq(codeHash, address(wrappedDoto).codehash);
        assertEq(decimals, 18);
        assertFalse(enabled);
    }

    function testV3WrappedNativeTokenCannotBeConfiguredAsUSDTOrDAI() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.InvalidQuoteAsset.selector,
                address(wrappedDoto)
            )
        );
        registry.configureQuoteAsset(
            TomanMarketRegistry.QuoteAssetKind.USDT,
            address(wrappedDoto),
            address(wrappedDoto).codehash
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.InvalidQuoteAsset.selector,
                address(wrappedDoto)
            )
        );
        registry.configureQuoteAsset(
            TomanMarketRegistry.QuoteAssetKind.DAI,
            address(wrappedDoto),
            address(wrappedDoto).codehash
        );
    }

    function testNewRegistryStartsWithAllQuoteAssetsUnconfigured() public {
        TomanMarketRegistry freshRegistry = new TomanMarketRegistry(
            address(this),
            address(toman),
            address(factory),
            address(manager),
            address(router),
            address(priceOracle)
        );

        for (uint8 kind; kind < 3; ++kind) {
            (address quoteToken, bytes32 codeHash, uint8 decimals, bool enabled) =
                freshRegistry.quoteAsset(TomanMarketRegistry.QuoteAssetKind(kind));
            (uint16 maxDeviation, bool configured) =
                freshRegistry.marketPriceConfig(TomanMarketRegistry.QuoteAssetKind(kind));

            assertEq(quoteToken, address(0));
            assertEq(codeHash, bytes32(0));
            assertEq(decimals, 0);
            assertFalse(enabled);
            assertEq(maxDeviation, 0);
            assertFalse(configured);
        }
    }

    function testQuoteAssetCodeHashAndDecimalsAreRecorded() public view {
        (address configured, bytes32 codeHash, uint8 decimals, bool enabled) =
            registry.quoteAsset(TomanMarketRegistry.QuoteAssetKind.USDT);
        assertEq(configured, address(usdt));
        assertEq(codeHash, address(usdt).codehash);
        assertEq(decimals, 6);
        assertTrue(enabled);
    }

    function testWrongChainIsRejected() public {
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(TomanMarketRegistry.WrongChain.selector, 1));
        new TomanMarketRegistry(
            address(this),
            address(toman),
            address(factory),
            address(manager),
            address(router),
            address(priceOracle)
        );
    }

    function testPositionManagerMustReferenceSameFactory() public {
        MockMarketFactory otherFactory = new MockMarketFactory();
        MockMarketPositionManager mismatchedManager =
            new MockMarketPositionManager(address(otherFactory), address(pool), address(wrappedDoto));

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.ExternalFactoryMismatch.selector,
                address(factory),
                address(otherFactory)
            )
        );
        new TomanMarketRegistry(
            address(this),
            address(toman),
            address(factory),
            address(mismatchedManager),
            address(router),
            address(priceOracle)
        );
    }

    function testQuoteAssetRuntimeCodeHashDriftDisablesMarketAndReenableFails() public {
        bytes32 recordedHash = address(usdt).codehash;
        vm.etch(address(usdt), hex"6001600055");
        bytes32 changedHash = address(usdt).codehash;
        assertTrue(recordedHash != changedHash);
        assertFalse(registry.isSupportedMarket(address(toman), address(usdt), 500));

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.InvalidRuntimeCodeHash.selector,
                recordedHash,
                changedHash
            )
        );
        registry.setQuoteAssetEnabled(TomanMarketRegistry.QuoteAssetKind.USDT, true);
    }

    function testQuoteAssetCannotBeConfiguredWithWrongCodeHash() public {
        MockMarketERC20 other = new MockMarketERC20("other", "OTHER", 18);
        vm.expectRevert(
            abi.encodeWithSelector(
                TomanMarketRegistry.InvalidRuntimeCodeHash.selector,
                bytes32(uint256(1)),
                address(other).codehash
            )
        );
        registry.configureQuoteAsset(
            TomanMarketRegistry.QuoteAssetKind.DAI,
            address(other),
            bytes32(uint256(1))
        );
    }

    function testQuoteAssetCannotBeUsedForAnotherKind() public {
        vm.expectRevert(
            abi.encodeWithSelector(TomanMarketRegistry.QuoteAssetAlreadyUsed.selector, address(usdt))
        );
        registry.configureQuoteAsset(
            TomanMarketRegistry.QuoteAssetKind.DAI,
            address(usdt),
            address(usdt).codehash
        );
    }

    function testFeeTierCannotBeEnabledUnlessFactorySupportsIt() public {
        vm.expectRevert(
            abi.encodeWithSelector(TomanMarketRegistry.InvalidFeeTier.selector, 2_500)
        );
        registry.setFeeTierEnabled(2_500, true);
    }

    function testMarketPriceConfigurationRequiresQuoteAssetAndBoundedDeviation() public {
        vm.expectRevert(TomanMarketRegistry.InvalidPriceConfiguration.selector);
        registry.setMarketPricePolicy(
            TomanMarketRegistry.QuoteAssetKind.DAI,
            500
        );

        vm.expectRevert(TomanMarketRegistry.InvalidPriceConfiguration.selector);
        registry.setMarketPricePolicy(
            TomanMarketRegistry.QuoteAssetKind.USDT,
            1_001
        );
    }

    function testOnlyGovernanceCanCreateGovernedPosition() public {
        vm.expectRevert(
            abi.encodeWithSelector(TomanGovernedLiquidityVault.UnauthorizedGovernance.selector, address(0xBEEF))
        );
        vm.prank(address(0xBEEF));
        vault.createPosition(
            address(usdt),
            500,
            -100,
            100,
            1_000,
            1_000,
            1,
            1,
            block.timestamp + 5 minutes
        );
    }

    function testGovernanceCanCreateAndCustodyV3PositionNft() public {
        address token0 = address(toman) < address(usdt) ? address(toman) : address(usdt);
        address token1 = address(toman) < address(usdt) ? address(usdt) : address(toman);
        MockMarketERC20(token0).mint(address(vault), 10_000);
        MockMarketERC20(token1).mint(address(vault), 10_000);

        (
            uint256 tokenId,
            uint128 liquidity,
            uint256 amount0,
            uint256 amount1,
            address createdPool
        ) = vault.createPosition(
            address(usdt),
            500,
            -100,
            100,
            1_000,
            2_000,
            100,
            200,
            block.timestamp + 5 minutes
        );

        assertEq(tokenId, 1);
        assertEq(liquidity, 3_000);
        assertEq(amount0, 1_000);
        assertEq(amount1, 2_000);
        assertEq(createdPool, address(pool));
        assertTrue(vault.managedPositions(tokenId));
        assertEq(vault.positionQuoteAsset(tokenId), address(usdt));
        assertEq(manager.ownerOf(tokenId), address(vault));
    }

    function testOnlyGovernanceCanManageAnExistingPosition() public {
        (uint256 tokenId,,,) = _createPosition();
        address outsider = address(0xBEEF);

        vm.startPrank(outsider);
        vm.expectRevert(
            abi.encodeWithSelector(TomanGovernedLiquidityVault.UnauthorizedGovernance.selector, outsider)
        );
        vault.increaseLiquidity(tokenId, 100, 100, 1, 1, block.timestamp + 5 minutes);
        vm.expectRevert(
            abi.encodeWithSelector(TomanGovernedLiquidityVault.UnauthorizedGovernance.selector, outsider)
        );
        vault.decreaseLiquidity(tokenId, 100, 1, 1, block.timestamp + 5 minutes);
        vm.expectRevert(
            abi.encodeWithSelector(TomanGovernedLiquidityVault.UnauthorizedGovernance.selector, outsider)
        );
        vault.collectFees(tokenId, type(uint128).max, type(uint128).max);
        vm.expectRevert(
            abi.encodeWithSelector(TomanGovernedLiquidityVault.UnauthorizedGovernance.selector, outsider)
        );
        vault.closePosition(tokenId, 1, 1, block.timestamp + 5 minutes);
        vm.stopPrank();
    }

    function testIncreaseLiquidityUsesExactTemporaryApprovals() public {
        (uint256 tokenId,,,) = _createPosition();
        address token0 = address(toman) < address(usdt) ? address(toman) : address(usdt);
        address token1 = address(toman) < address(usdt) ? address(usdt) : address(toman);
        MockMarketERC20(token0).mint(address(vault), 500);
        MockMarketERC20(token1).mint(address(vault), 700);

        (uint128 increased, uint256 amount0, uint256 amount1) =
            vault.increaseLiquidity(tokenId, 500, 700, 1, 1, block.timestamp + 5 minutes);

        assertEq(increased, 1_200);
        assertEq(amount0, 500);
        assertEq(amount1, 700);
        assertEq(MockMarketERC20(token0).allowance(address(vault), address(manager)), 0);
        assertEq(MockMarketERC20(token1).allowance(address(vault), address(manager)), 0);
    }

    function testStaleOracleBlocksIncreasingExistingPosition() public {
        (uint256 tokenId,,,) = _createPosition();
        priceOracle.setStale(keccak256("IRR_PER_USDT"), true);

        address token0 = address(toman) < address(usdt) ? address(toman) : address(usdt);
        address token1 = address(toman) < address(usdt) ? address(usdt) : address(toman);
        assertFalse(registry.isSupportedMarket(token0, token1, 500));
        vm.expectRevert(
            abi.encodeWithSelector(
                TomanGovernedLiquidityVault.UnsupportedMarket.selector,
                token0,
                token1,
                500
            )
        );
        vault.increaseLiquidity(tokenId, 100, 100, 1, 1, block.timestamp + 5 minutes);
    }

    function testPoolPriceOutsideLiveOracleRangeBlocksIncreasingPosition() public {
        (uint256 tokenId,,,) = _createPosition();
        (uint160 referenceSqrtPriceX96, uint16 maxDeviationBps,) =
            registry.getCurrentMarketPrice(address(usdt));
        uint160 actualSqrtPriceX96 = uint160(uint256(referenceSqrtPriceX96) * 2);
        pool.setSqrtPrice(actualSqrtPriceX96);

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanGovernedLiquidityVault.PoolPriceOutsideGovernedRange.selector,
                actualSqrtPriceX96,
                referenceSqrtPriceX96,
                maxDeviationBps
            )
        );
        vault.increaseLiquidity(tokenId, 100, 100, 1, 1, block.timestamp + 5 minutes);
    }

    function testDecreaseAndCollectReturnsAssetsOnlyToTimelock() public {
        (uint256 tokenId,,,) = _createPosition();
        (uint256 amount0, uint256 amount1) =
            vault.decreaseLiquidity(tokenId, 1_500, 1, 1, block.timestamp + 5 minutes);
        assertEq(amount0, 500);
        assertEq(amount1, 1_000);

        (uint256 collected0, uint256 collected1) =
            vault.collectFees(tokenId, type(uint128).max, type(uint128).max);
        assertEq(collected0, 500);
        assertEq(collected1, 1_000);

        address token0 = address(toman) < address(usdt) ? address(toman) : address(usdt);
        address token1 = address(toman) < address(usdt) ? address(usdt) : address(toman);
        assertEq(MockMarketERC20(token0).balanceOf(address(this)), 500);
        assertEq(MockMarketERC20(token1).balanceOf(address(this)), 1_000);
    }

    function testClosePositionUnwindsCollectsToTimelockAndBurnsNft() public {
        (uint256 tokenId,,,) = _createPosition();
        (uint256 collected0, uint256 collected1) =
            vault.closePosition(tokenId, 1, 1, block.timestamp + 5 minutes);
        assertEq(collected0, 1_000);
        assertEq(collected1, 2_000);
        assertFalse(vault.managedPositions(tokenId));
        assertEq(MockMarketERC20(address(toman)).balanceOf(address(this)) +
            MockMarketERC20(address(usdt)).balanceOf(address(this)), 3_000);
    }

    function testDisablingQuotePreventsAddingLiquidityButAllowsExit() public {
        (uint256 tokenId,,,) = _createPosition();
        registry.setQuoteAssetEnabled(TomanMarketRegistry.QuoteAssetKind.USDT, false);
        vm.expectRevert(
            abi.encodeWithSelector(
                TomanGovernedLiquidityVault.UnsupportedMarket.selector,
                address(toman) < address(usdt) ? address(toman) : address(usdt),
                address(toman) < address(usdt) ? address(usdt) : address(toman),
                500
            )
        );
        vault.increaseLiquidity(tokenId, 1, 1, 0, 0, block.timestamp + 5 minutes);

        // A disabled quote prevents new exposure, but withdrawal/collection remains possible.
        vault.closePosition(tokenId, 0, 0, block.timestamp + 5 minutes);
        assertFalse(vault.managedPositions(tokenId));
    }

    function _createPosition()
        internal
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)
    {
        address token0 = address(toman) < address(usdt) ? address(toman) : address(usdt);
        address token1 = address(toman) < address(usdt) ? address(usdt) : address(toman);
        MockMarketERC20(token0).mint(address(vault), 1_000);
        MockMarketERC20(token1).mint(address(vault), 2_000);
        (tokenId, liquidity, amount0, amount1,) = vault.createPosition(
            address(usdt),
            500,
            -100,
            100,
            1_000,
            2_000,
            1,
            1,
            block.timestamp + 5 minutes
        );
    }

    function testExistingPoolPriceMustBeWithinLiveOracleDeviation() public {
        (uint160 referenceSqrtPriceX96, uint16 maxDeviationBps,) =
            registry.getCurrentMarketPrice(address(usdt));
        uint160 actualSqrtPriceX96 = uint160(uint256(referenceSqrtPriceX96) * 2);
        pool.setSqrtPrice(actualSqrtPriceX96);

        address token0 = address(toman) < address(usdt) ? address(toman) : address(usdt);
        address token1 = address(toman) < address(usdt) ? address(usdt) : address(toman);
        MockMarketERC20(token0).mint(address(vault), 10_000);
        MockMarketERC20(token1).mint(address(vault), 10_000);

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanGovernedLiquidityVault.PoolPriceOutsideGovernedRange.selector,
                actualSqrtPriceX96,
                referenceSqrtPriceX96,
                maxDeviationBps
            )
        );
        vault.createPosition(
            address(usdt),
            500,
            -100,
            100,
            1_000,
            1_000,
            1,
            1,
            block.timestamp + 5 minutes
        );
    }

    function testStalePriceOracleFailsClosedForPoolCreation() public {
        priceOracle.setStale(keccak256("IRR_PER_USDT"), true);

        address token0 = address(toman) < address(usdt) ? address(toman) : address(usdt);
        address token1 = address(toman) < address(usdt) ? address(usdt) : address(toman);
        assertFalse(registry.isSupportedMarket(token0, token1, 500));
        vm.expectRevert(
            abi.encodeWithSelector(
                TomanGovernedLiquidityVault.UnsupportedMarket.selector,
                token0,
                token1,
                500
            )
        );
        vault.createPosition(
            address(usdt),
            500,
            -100,
            100,
            1_000,
            1_000,
            1,
            1,
            block.timestamp + 5 minutes
        );
    }

    function testWDOTOPriceUsesUSDTPerDotoTimesIRRPerUsdt() public {
        priceOracle.setPrice(keccak256("USDT_PER_DOTO"), 2e18, uint64(block.timestamp));
        registry.configureQuoteAsset(
            TomanMarketRegistry.QuoteAssetKind.WDOTO,
            address(wrappedDoto),
            address(wrappedDoto).codehash
        );
        registry.setMarketPricePolicy(TomanMarketRegistry.QuoteAssetKind.WDOTO, 500);
        registry.setQuoteAssetEnabled(TomanMarketRegistry.QuoteAssetKind.WDOTO, true);

        (uint160 wdotoSqrtPriceX96,,uint64 observedAt) =
            registry.getCurrentMarketPrice(address(wrappedDoto));
        (uint160 usdtSqrtPriceX96,,) = registry.getCurrentMarketPrice(address(usdt));

        assertTrue(wdotoSqrtPriceX96 > 0);
        assertTrue(usdtSqrtPriceX96 > 0);
        assertEq(observedAt, uint64(block.timestamp));
        assertTrue(wdotoSqrtPriceX96 != usdtSqrtPriceX96);
    }

    function testTickRangeMustRespectFactorySpacing() public {
        address token0 = address(toman) < address(usdt) ? address(toman) : address(usdt);
        address token1 = address(toman) < address(usdt) ? address(usdt) : address(toman);
        MockMarketERC20(token0).mint(address(vault), 10_000);
        MockMarketERC20(token1).mint(address(vault), 10_000);

        vm.expectRevert(
            abi.encodeWithSelector(
                TomanGovernedLiquidityVault.InvalidTickRange.selector,
                -101,
                100,
                10
            )
        );
        vault.createPosition(
            address(usdt),
            500,
            -101,
            100,
            1_000,
            1_000,
            1,
            1,
            block.timestamp + 5 minutes
        );
    }
}
