// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IDotOneV3Factory} from "./interfaces/IDotOneV3Factory.sol";
import {IDotOneV3PositionManager} from "./interfaces/IDotOneV3PositionManager.sol";
import {IDotOneV3SwapRouter} from "./interfaces/IDotOneV3SwapRouter.sol";

/// @title TomanMarketRegistry
/// @notice Governance-controlled allowlist for TOMAN's DotOneSwap V3 spot markets.
/// @dev Only the dual-chamber Timelock should hold DEFAULT_ADMIN_ROLE after deployment.
contract TomanMarketRegistry is AccessControl {
    uint256 public constant DOTONE_CHAIN_ID = 505;
    uint16 public constant MAX_SQRT_PRICE_DEVIATION_BPS = 1_000;
    uint160 public constant MIN_SQRT_PRICE_X96 = 4_295_128_739;
    uint160 public constant MAX_SQRT_PRICE_X96 =
        1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    enum QuoteAssetKind {
        USDT,
        DAI,
        WDOTO
    }

    struct QuoteAssetConfig {
        address token;
        bytes32 runtimeCodeHash;
        uint8 decimals;
        bool enabled;
    }

    struct PriceConfig {
        uint160 referenceSqrtPriceX96;
        uint16 maxDeviationBps;
        bool configured;
    }

    address public immutable tomanToken;
    IDotOneV3Factory public immutable v3Factory;
    IDotOneV3PositionManager public immutable positionManager;
    IDotOneV3SwapRouter public immutable swapRouter;
    address public immutable wrappedNativeToken;

    mapping(QuoteAssetKind kind => QuoteAssetConfig config) private _quoteAssets;
    mapping(QuoteAssetKind kind => PriceConfig config) private _priceConfigs;
    mapping(address token => QuoteAssetKind kind) private _quoteKindByToken;
    mapping(address token => bool known) public isKnownQuoteAsset;
    mapping(uint24 fee => bool enabled) public feeTierEnabled;
    mapping(uint24 fee => int24 spacing) public factoryFeeTickSpacing;

    error WrongChain(uint256 actualChainId);
    error ZeroAddress();
    error ExternalContractHasNoCode(address target);
    error ExternalFactoryMismatch(address expected, address actual);
    error ExternalWrappedNativeMismatch(address expected, address actual);
    error InvalidWrappedNativeToken(address wrapper);
    error InvalidQuoteAsset(address token);
    error QuoteAssetAlreadyUsed(address token);
    error QuoteAssetNotConfigured(QuoteAssetKind kind);
    error QuoteAssetStillEnabled(QuoteAssetKind kind);
    error InvalidRuntimeCodeHash(bytes32 expected, bytes32 actual);
    error UnsupportedDecimals(uint8 decimals);
    error QuoteAssetDecimalsChanged(address token, uint8 expected, uint8 actual);
    error FeeTierNotEnabled(uint24 fee);
    error InvalidFeeTier(uint24 fee);
    error InvalidPriceConfiguration();
    error UnknownQuoteAsset(address token);

    event QuoteAssetConfigured(
        QuoteAssetKind indexed kind,
        address indexed token,
        uint8 decimals,
        bytes32 runtimeCodeHash
    );
    event QuoteAssetEnabled(QuoteAssetKind indexed kind, address indexed token, bool enabled);
    event FeeTierStatusChanged(uint24 indexed fee, int24 tickSpacing, bool enabled);
    event MarketPriceConfigured(
        QuoteAssetKind indexed kind,
        address indexed quoteToken,
        uint160 referenceSqrtPriceX96,
        uint16 maxDeviationBps
    );

    constructor(
        address admin,
        address tomanToken_,
        address factory_,
        address positionManager_,
        address swapRouter_
    ) {
        if (block.chainid != DOTONE_CHAIN_ID) revert WrongChain(block.chainid);
        if (
            admin == address(0) ||
            tomanToken_ == address(0) ||
            factory_ == address(0) ||
            positionManager_ == address(0) ||
            swapRouter_ == address(0)
        ) revert ZeroAddress();

        _requireCode(tomanToken_);
        _requireCode(factory_);
        _requireCode(positionManager_);
        _requireCode(swapRouter_);

        address managerFactory = IDotOneV3PositionManager(positionManager_).factory();
        if (managerFactory != factory_) revert ExternalFactoryMismatch(factory_, managerFactory);

        address routerFactory = IDotOneV3SwapRouter(swapRouter_).factory();
        if (routerFactory != factory_) revert ExternalFactoryMismatch(factory_, routerFactory);

        address managerWrappedNative = IDotOneV3PositionManager(positionManager_).WETH9();
        address routerWrappedNative = IDotOneV3SwapRouter(swapRouter_).WETH9();
        if (
            managerWrappedNative == address(0) ||
            routerWrappedNative != managerWrappedNative
        ) revert ExternalWrappedNativeMismatch(managerWrappedNative, routerWrappedNative);
        if (
            managerWrappedNative == tomanToken_ ||
            managerWrappedNative == factory_ ||
            managerWrappedNative == positionManager_ ||
            managerWrappedNative == swapRouter_
        ) revert InvalidWrappedNativeToken(managerWrappedNative);
        _requireCode(managerWrappedNative);

        tomanToken = tomanToken_;
        v3Factory = IDotOneV3Factory(factory_);
        positionManager = IDotOneV3PositionManager(positionManager_);
        swapRouter = IDotOneV3SwapRouter(swapRouter_);
        wrappedNativeToken = managerWrappedNative;

        _grantRole(DEFAULT_ADMIN_ROLE, admin);

        // These are only enabled when the deployed factory reports a live tick spacing.
        _cacheFactoryFeeTier(500);
        _cacheFactoryFeeTier(3_000);
        _cacheFactoryFeeTier(10_000);
    }

    function _assertQuoteAssetIntegrity(QuoteAssetConfig storage config) private view {
        bytes32 actualCodeHash = config.token.codehash;
        if (actualCodeHash != config.runtimeCodeHash) {
            revert InvalidRuntimeCodeHash(config.runtimeCodeHash, actualCodeHash);
        }
        uint8 actualDecimals = IERC20Metadata(config.token).decimals();
        if (actualDecimals != config.decimals) {
            revert QuoteAssetDecimalsChanged(config.token, config.decimals, actualDecimals);
        }
    }

    function _requireCode(address target) private view {
        if (target.code.length == 0) revert ExternalContractHasNoCode(target);
    }

    function _cacheFactoryFeeTier(uint24 fee) private {
        int24 spacing = v3Factory.feeAmountTickSpacing(fee);
        if (spacing > 0) {
            factoryFeeTickSpacing[fee] = spacing;
            // A Factory fee tier being available does not auto-enable it for TOMAN markets.
            emit FeeTierStatusChanged(fee, spacing, false);
        }
    }

    /// @notice Configure a quote-token address after independently verifying its official chain mapping.
    /// @dev The expected runtime code hash must be supplied from a reviewed DotOne deployment record.
    function configureQuoteAsset(
        QuoteAssetKind kind,
        address token,
        bytes32 expectedRuntimeCodeHash
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (token == address(0) || token == tomanToken) revert InvalidQuoteAsset(token);
        if (
            (kind == QuoteAssetKind.WDOTO && token != wrappedNativeToken) ||
            (kind != QuoteAssetKind.WDOTO && token == wrappedNativeToken)
        ) revert InvalidQuoteAsset(token);
        _requireCode(token);
        if (expectedRuntimeCodeHash == bytes32(0)) revert InvalidRuntimeCodeHash(expectedRuntimeCodeHash, token.codehash);
        if (token.codehash != expectedRuntimeCodeHash) {
            revert InvalidRuntimeCodeHash(expectedRuntimeCodeHash, token.codehash);
        }

        QuoteAssetConfig storage existing = _quoteAssets[kind];
        if (existing.token != address(0) && existing.enabled) revert QuoteAssetStillEnabled(kind);
        if (isKnownQuoteAsset[token] && _quoteKindByToken[token] != kind) {
            revert QuoteAssetAlreadyUsed(token);
        }

        uint8 tokenDecimals = IERC20Metadata(token).decimals();
        if (tokenDecimals == 0 || tokenDecimals > 24) revert UnsupportedDecimals(tokenDecimals);

        if (existing.token != address(0)) {
            isKnownQuoteAsset[existing.token] = false;
        }

        _quoteAssets[kind] = QuoteAssetConfig({
            token: token,
            runtimeCodeHash: expectedRuntimeCodeHash,
            decimals: tokenDecimals,
            enabled: false
        });
        _quoteKindByToken[token] = kind;
        isKnownQuoteAsset[token] = true;

        // A price configuration is address-specific and must be approved again for a replacement token.
        delete _priceConfigs[kind];

        emit QuoteAssetConfigured(kind, token, tokenDecimals, expectedRuntimeCodeHash);
    }

    function setQuoteAssetEnabled(QuoteAssetKind kind, bool enabled)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        QuoteAssetConfig storage config = _quoteAssets[kind];
        if (config.token == address(0)) revert QuoteAssetNotConfigured(kind);
        if (enabled) {
            if (!_priceConfigs[kind].configured) revert InvalidPriceConfiguration();
            _assertQuoteAssetIntegrity(config);
        }
        config.enabled = enabled;
        emit QuoteAssetEnabled(kind, config.token, enabled);
    }

    /// @notice Enable or disable a fee tier only when the official factory exposes a non-zero tick spacing.
    function setFeeTierEnabled(uint24 fee, bool enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        int24 spacing = v3Factory.feeAmountTickSpacing(fee);
        if (spacing <= 0 || spacing != factoryFeeTickSpacing[fee]) revert InvalidFeeTier(fee);
        feeTierEnabled[fee] = enabled;
        emit FeeTierStatusChanged(fee, spacing, enabled);
    }

    /// @notice Store a governance-approved reference pool price in raw token1/token0 sqrt-X96 units.
    /// @dev Derive this off-chain from the approved oracle and token decimals; the contract does not infer a price.
    function setMarketPriceConfig(
        QuoteAssetKind kind,
        uint160 referenceSqrtPriceX96,
        uint16 maxDeviationBps
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        QuoteAssetConfig storage quote = _quoteAssets[kind];
        if (quote.token == address(0)) revert InvalidPriceConfiguration();
        _assertQuoteAssetIntegrity(quote);
        if (
            referenceSqrtPriceX96 <= MIN_SQRT_PRICE_X96 ||
            referenceSqrtPriceX96 >= MAX_SQRT_PRICE_X96 ||
            maxDeviationBps > MAX_SQRT_PRICE_DEVIATION_BPS
        ) revert InvalidPriceConfiguration();

        _priceConfigs[kind] = PriceConfig({
            referenceSqrtPriceX96: referenceSqrtPriceX96,
            maxDeviationBps: maxDeviationBps,
            configured: true
        });

        emit MarketPriceConfigured(kind, quote.token, referenceSqrtPriceX96, maxDeviationBps);
    }

    function quoteAsset(QuoteAssetKind kind)
        external
        view
        returns (address token, bytes32 runtimeCodeHash, uint8 decimals, bool enabled)
    {
        QuoteAssetConfig memory config = _quoteAssets[kind];
        return (config.token, config.runtimeCodeHash, config.decimals, config.enabled);
    }

    function marketPriceConfig(QuoteAssetKind kind)
        external
        view
        returns (uint160 referenceSqrtPriceX96, uint16 maxDeviationBps, bool configured)
    {
        PriceConfig memory config = _priceConfigs[kind];
        return (config.referenceSqrtPriceX96, config.maxDeviationBps, config.configured);
    }

    function kindForQuoteToken(address token) external view returns (QuoteAssetKind) {
        if (!isKnownQuoteAsset[token]) revert UnknownQuoteAsset(token);
        return _quoteKindByToken[token];
    }

    function isSupportedMarket(address tokenA, address tokenB, uint24 fee) public view returns (bool) {
        if (!feeTierEnabled[fee]) return false;
        address quote = tokenA == tomanToken ? tokenB : (tokenB == tomanToken ? tokenA : address(0));
        if (quote == address(0) || !isKnownQuoteAsset[quote]) return false;
        QuoteAssetKind kind = _quoteKindByToken[quote];
        QuoteAssetConfig memory quoteConfig = _quoteAssets[kind];
        if (
            !quoteConfig.enabled ||
            quoteConfig.token.codehash != quoteConfig.runtimeCodeHash ||
            IERC20Metadata(quoteConfig.token).decimals() != quoteConfig.decimals
        ) return false;
        return _priceConfigs[kind].configured;
    }

    function getMarketPriceConfig(address quoteToken)
        external
        view
        returns (uint160 referenceSqrtPriceX96, uint16 maxDeviationBps, bool enabled)
    {
        if (!isKnownQuoteAsset[quoteToken]) revert UnknownQuoteAsset(quoteToken);
        QuoteAssetKind kind = _quoteKindByToken[quoteToken];
        PriceConfig memory config = _priceConfigs[kind];
        return (
            config.referenceSqrtPriceX96,
            config.maxDeviationBps,
            _quoteAssets[kind].enabled &&
            _quoteAssets[kind].token.codehash == _quoteAssets[kind].runtimeCodeHash &&
            IERC20Metadata(_quoteAssets[kind].token).decimals() == _quoteAssets[kind].decimals &&
            config.configured
        );
    }

    function poolFor(address quoteToken, uint24 fee) external view returns (address) {
        if (!isKnownQuoteAsset[quoteToken]) revert UnknownQuoteAsset(quoteToken);
        return v3Factory.getPool(tomanToken, quoteToken, fee);
    }

    function tickSpacing(uint24 fee) external view returns (int24) {
        int24 spacing = factoryFeeTickSpacing[fee];
        if (spacing <= 0) revert FeeTierNotEnabled(fee);
        return spacing;
    }
}
