// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ITomanMarketPriceOracle} from "../markets/interfaces/ITomanMarketPriceOracle.sol";

/// @title TomanMarginEngine
/// @notice Isolated-margin, TOMAN-collateralized leveraged synthetic markets.
/// @dev PnL is settled only in canonical TOMAN. Each position reserves its maximum capped profit
///      from the insurance pool before opening. The initial funding model is a time-based financing
///      charge paid to insurance, not a bilateral long/short funding transfer.
contract TomanMarginEngine is AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant WAD = 1e18;
    uint256 public constant BPS = 10_000;
    uint16 public constant MAX_LEVERAGE_BPS = 50_000; // 5x
    uint16 public constant MAX_TRADING_FEE_BPS = 500; // 5%
    uint16 public constant MAX_FUNDING_BPS_PER_HOUR = 25;
    uint16 public constant MAX_LIQUIDATOR_REWARD_BPS = 1_000; // 10%
    uint16 public constant MAX_ORACLE_DEVIATION_BPS = 3_000; // 30%
    uint64 public constant MAX_EMERGENCY_SETTLEMENT_VALIDITY = 1 days;

    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    bytes32 public constant UNPAUSER_ROLE = keccak256("UNPAUSER_ROLE");
    bytes32 public constant EMERGENCY_SETTLEMENT_ROLE = keccak256("EMERGENCY_SETTLEMENT_ROLE");

    struct MarketConfig {
        bytes32 pricePairId;
        uint16 maxLeverageBps;
        uint16 maintenanceMarginBps;
        uint16 tradingFeeBps;
        uint16 fundingRateBpsPerHour;
        uint16 liquidatorRewardBps;
        uint16 maxProfitBps;
        uint16 maxOracleDeviationBps;
        uint256 maxOpenInterestWad;
        bool enabled;
    }

    struct Market {
        MarketConfig config;
        uint256 openInterestWad;
        uint256 fundingIndexWad;
        uint256 lastMarkPriceWad;
        uint64 fundingUpdatedAt;
        bool circuitBroken;
    }

    struct Position {
        address owner;
        bytes32 marketId;
        bool isLong;
        bool active;
        uint64 openedAt;
        uint256 collateralWad;
        uint256 notionalWad;
        uint256 baseSizeWad;
        uint256 entryPriceWad;
        uint256 fundingIndexAtOpenWad;
        uint256 reservedProfitWad;
    }

    struct EmergencySettlementPrice {
        uint256 priceWad;
        uint64 validUntil;
    }

    struct Settlement {
        uint256 payoutWad;
        uint256 realizedLossWad;
        uint256 fundingPaidWad;
        uint256 feePaidWad;
        int256 realizedPnlWad;
    }

    IERC20 public immutable toman;
    ITomanMarketPriceOracle public immutable priceOracle;

    mapping(bytes32 marketId => Market market) private _markets;
    mapping(uint256 positionId => Position position) public positions;
    mapping(bytes32 marketId => EmergencySettlementPrice price) public emergencySettlementPrices;
    uint256 public nextPositionId = 1;

    /// @notice Insurance assets available for realized PnL; reservedInsurance is a subset of this balance.
    uint256 public insuranceBalance;
    uint256 public reservedInsurance;
    uint256 public totalPositionCollateral;

    error ZeroAddress();
    error InvalidMarket();
    error InvalidMarketConfig();
    error MarketDisabled(bytes32 marketId);
    error MarketCircuitBroken(bytes32 marketId);
    error PriceReferenceNotInitialized(bytes32 marketId);
    error OracleDeviationExceeded(uint256 deviationBps, uint256 maximumBps);
    error EntryPriceSlippage(uint256 priceWad, uint256 limitPriceWad);
    error InvalidAmount();
    error InvalidMargin(uint256 supplied, uint256 required);
    error OpenInterestLimitExceeded(uint256 requested, uint256 available);
    error InsufficientFreeInsurance(uint256 required, uint256 available);
    error PositionNotFound(uint256 positionId);
    error NotPositionOwner(uint256 positionId, address caller);
    error PositionNotLiquidatable(uint256 positionId, uint256 equity, uint256 maintenanceMargin);
    error PnlOverflow();
    error InexactTokenTransfer(uint256 expected, uint256 received);
    error MinimumPayoutNotMet(uint256 payout, uint256 minimum);
    error InsuranceAccountingInvariant();
    error EmergencySettlementRequiresCircuitBreaker(bytes32 marketId);
    error InvalidEmergencySettlementPrice();
    error EmergencySettlementPriceUnavailable(bytes32 marketId);
    error EmergencySettlementPriceExpired(bytes32 marketId, uint64 validUntil);

    event MarketConfigured(bytes32 indexed marketId, bytes32 indexed pricePairId, bool enabled);
    event MarketPriceReferenceInvalidated(
        bytes32 indexed marketId,
        bytes32 indexed previousPairId,
        bytes32 indexed newPairId
    );
    event MarketPriceRefreshed(bytes32 indexed marketId, uint256 priceWad, uint64 observedAt);
    event MarketCircuitBreakerTriggered(
        bytes32 indexed marketId,
        uint256 previousPriceWad,
        uint256 proposedPriceWad,
        uint256 deviationBps
    );
    event MarketCircuitBreakerReset(bytes32 indexed marketId, address indexed admin);
    event EmergencySettlementPriceSet(
        bytes32 indexed marketId,
        uint256 priceWad,
        uint64 validUntil,
        address indexed admin
    );
    event EmergencySettlementPriceCleared(bytes32 indexed marketId, address indexed admin);
    event InsuranceFunded(address indexed provider, uint256 amount, uint256 newBalance);
    event PositionOpened(
        uint256 indexed positionId,
        bytes32 indexed marketId,
        address indexed trader,
        bool isLong,
        uint256 notionalWad,
        uint256 collateralWad,
        uint256 entryPriceWad,
        uint256 reservedProfitWad
    );
    event PositionClosed(
        uint256 indexed positionId,
        address indexed trader,
        uint256 exitPriceWad,
        int256 realizedPnlWad,
        uint256 fundingPaidWad,
        uint256 feePaidWad,
        uint256 payoutWad
    );
    event PositionLiquidated(
        uint256 indexed positionId,
        address indexed trader,
        address indexed liquidator,
        uint256 markPriceWad,
        uint256 liquidatorRewardWad,
        uint256 ownerPayoutWad
    );

    constructor(
        address governance,
        address emergencyPauser,
        address tomanToken,
        address oracle
    ) {
        if (
            governance == address(0) ||
            emergencyPauser == address(0) ||
            tomanToken == address(0) ||
            oracle == address(0)
        ) revert ZeroAddress();
        if (tomanToken.code.length == 0 || oracle.code.length == 0) revert ZeroAddress();

        toman = IERC20(tomanToken);
        priceOracle = ITomanMarketPriceOracle(oracle);
        _grantRole(DEFAULT_ADMIN_ROLE, governance);
        _grantRole(PAUSER_ROLE, emergencyPauser);
        _grantRole(UNPAUSER_ROLE, governance);
        _grantRole(EMERGENCY_SETTLEMENT_ROLE, emergencyPauser);
    }

    /// @notice Create or update an oracle-priced TOMAN market.
    /// @dev Existing positions keep their entry price, notional and reserved profit; funding under
    ///      the previous rate is accrued before a rate change is applied.
    function configureMarket(bytes32 marketId, MarketConfig calldata config)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        if (marketId == bytes32(0) || config.pricePairId == bytes32(0)) revert InvalidMarket();
        if (
            config.maxLeverageBps < BPS ||
            config.maxLeverageBps > MAX_LEVERAGE_BPS ||
            config.maintenanceMarginBps == 0 ||
            config.maintenanceMarginBps >= BPS ||
            config.tradingFeeBps > MAX_TRADING_FEE_BPS ||
            config.fundingRateBpsPerHour > MAX_FUNDING_BPS_PER_HOUR ||
            config.liquidatorRewardBps > MAX_LIQUIDATOR_REWARD_BPS ||
            config.maxProfitBps == 0 ||
            config.maxProfitBps > BPS ||
            config.maxOracleDeviationBps == 0 ||
            config.maxOracleDeviationBps > MAX_ORACLE_DEVIATION_BPS ||
            config.maxOpenInterestWad == 0
        ) revert InvalidMarketConfig();

        uint256 initialMarginBps = Math.mulDiv(BPS, BPS, config.maxLeverageBps);
        if (config.maintenanceMarginBps >= initialMarginBps) revert InvalidMarketConfig();

        Market storage market = _markets[marketId];
        bytes32 previousPairId = market.config.pricePairId;
        bool pricePairChanged = previousPairId != bytes32(0) && previousPairId != config.pricePairId;
        if (market.openInterestWad != 0 && pricePairChanged) revert InvalidMarketConfig();

        if (market.fundingUpdatedAt != 0) _accrueMarketFunding(market);
        else market.fundingUpdatedAt = uint64(block.timestamp);

        if (pricePairChanged) {
            // A reference price is denominated in its old pair and must never seed a different pair.
            market.lastMarkPriceWad = 0;
            delete emergencySettlementPrices[marketId];
            emit MarketPriceReferenceInvalidated(marketId, previousPairId, config.pricePairId);
            // Preserve a previously tripped breaker. Governance must explicitly review and reset it.
        }

        market.config = config;
        emit MarketConfigured(marketId, config.pricePairId, config.enabled);
    }

    /// @notice Anyone can add TOMAN liquidity to the non-withdrawable insurance pool.
    function fundInsurance(uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidAmount();
        uint256 beforeBalance = toman.balanceOf(address(this));
        toman.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = toman.balanceOf(address(this)) - beforeBalance;
        if (received != amount) revert InexactTokenTransfer(amount, received);

        insuranceBalance += amount;
        _assertSolvent();
        emit InsuranceFunded(msg.sender, amount, insuranceBalance);
    }

    /// @notice Seed/update the explicit market price reference; excessive moves trip the market breaker.
    /// @dev Anyone may call this function. Opening/closing/liquidation use the oracle and compare against
    ///      this reference; they never silently reset it.
    function refreshMarketPrice(bytes32 marketId) external returns (bool accepted) {
        Market storage market = _market(marketId);
        if (market.circuitBroken) revert MarketCircuitBroken(marketId);

        (uint256 priceWad, uint64 observedAt) = priceOracle.getPrice(market.config.pricePairId);
        if (priceWad == 0 || observedAt > block.timestamp) revert InvalidMarket();

        uint256 previous = market.lastMarkPriceWad;
        if (previous != 0) {
            uint256 delta = priceWad > previous ? priceWad - previous : previous - priceWad;
            uint256 deviation = Math.mulDiv(delta, BPS, previous);
            if (deviation > market.config.maxOracleDeviationBps) {
                market.circuitBroken = true;
                emit MarketCircuitBreakerTriggered(marketId, previous, priceWad, deviation);
                return false;
            }
        }

        market.lastMarkPriceWad = priceWad;
        emit MarketPriceRefreshed(marketId, priceWad, observedAt);
        return true;
    }

    /// @notice Clear a market breaker only after its upstream oracle incident has been reviewed.
    /// @dev Clearing also discards the old price reference; a fresh call to refreshMarketPrice is required
    ///      before any new position or position settlement can execute.
    function resetMarketCircuitBreaker(bytes32 marketId)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        Market storage market = _market(marketId);
        if (!market.circuitBroken) revert InvalidMarket();
        market.circuitBroken = false;
        market.lastMarkPriceWad = 0;
        delete emergencySettlementPrices[marketId];
        emit EmergencySettlementPriceCleared(marketId, msg.sender);
        emit MarketCircuitBreakerReset(marketId, msg.sender);
    }

    /// @notice Set a short-lived governance price for closing/liquidating positions after a breaker.
    /// @dev This never re-enables new positions. The value is visible on-chain and expires within 24 hours.
    function setEmergencySettlementPrice(bytes32 marketId, uint256 priceWad, uint64 validUntil)
        external
        onlyRole(EMERGENCY_SETTLEMENT_ROLE)
    {
        Market storage market = _market(marketId);
        if (!market.circuitBroken) revert EmergencySettlementRequiresCircuitBreaker(marketId);
        if (
            priceWad == 0 ||
            validUntil <= block.timestamp ||
            validUntil > block.timestamp + MAX_EMERGENCY_SETTLEMENT_VALIDITY
        ) revert InvalidEmergencySettlementPrice();

        emergencySettlementPrices[marketId] = EmergencySettlementPrice({
            priceWad: priceWad,
            validUntil: validUntil
        });
        emit EmergencySettlementPriceSet(marketId, priceWad, validUntil, msg.sender);
    }

    function clearEmergencySettlementPrice(bytes32 marketId)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        _market(marketId);
        delete emergencySettlementPrices[marketId];
        emit EmergencySettlementPriceCleared(marketId, msg.sender);
    }

    function pauseEngine() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpauseEngine() external onlyRole(UNPAUSER_ROLE) {
        _unpause();
    }

    /// @notice Open a single isolated TOMAN-collateralized position.
    /// @param notionalWad Desired quote exposure in TOMAN base units (18 decimals).
    /// @param collateralWad Gross TOMAN margin deposited by the trader, including the opening fee.
    function openPosition(
        bytes32 marketId,
        bool isLong,
        uint256 notionalWad,
        uint256 collateralWad,
        uint256 limitPriceWad
    ) external nonReentrant whenNotPaused returns (uint256 positionId) {
        if (notionalWad == 0 || collateralWad == 0) revert InvalidAmount();
        Market storage market = _market(marketId);
        if (!market.config.enabled) revert MarketDisabled(marketId);
        _accrueMarketFunding(market);

        uint256 priceWad = _validatedPrice(marketId, market);
        if (limitPriceWad == 0) revert InvalidAmount();
        if (isLong && priceWad > limitPriceWad) {
            revert EntryPriceSlippage(priceWad, limitPriceWad);
        }
        if (!isLong && priceWad < limitPriceWad) {
            revert EntryPriceSlippage(priceWad, limitPriceWad);
        }

        uint256 baseSizeWad = Math.mulDiv(notionalWad, WAD, priceWad);
        if (baseSizeWad == 0) revert InvalidAmount();
        uint256 actualNotionalWad = Math.mulDiv(baseSizeWad, priceWad, WAD);
        if (actualNotionalWad == 0) revert InvalidAmount();

        if (
            actualNotionalWad > market.config.maxOpenInterestWad ||
            market.openInterestWad > market.config.maxOpenInterestWad - actualNotionalWad
        ) {
            uint256 available = market.openInterestWad >= market.config.maxOpenInterestWad
                ? 0
                : market.config.maxOpenInterestWad - market.openInterestWad;
            revert OpenInterestLimitExceeded(actualNotionalWad, available);
        }

        uint256 minimumMargin = Math.mulDiv(
            actualNotionalWad,
            BPS,
            market.config.maxLeverageBps,
            Math.Rounding.Ceil
        );
        uint256 openingFee = Math.mulDiv(actualNotionalWad, market.config.tradingFeeBps, BPS);
        if (collateralWad <= openingFee || collateralWad - openingFee < minimumMargin) {
            revert InvalidMargin(collateralWad, minimumMargin + openingFee);
        }

        uint256 profitReserve = Math.mulDiv(actualNotionalWad, market.config.maxProfitBps, BPS);
        uint256 freeInsurance = insuranceBalance > reservedInsurance
            ? insuranceBalance - reservedInsurance
            : 0;
        if (profitReserve > freeInsurance) {
            revert InsufficientFreeInsurance(profitReserve, freeInsurance);
        }

        uint256 beforeBalance = toman.balanceOf(address(this));
        toman.safeTransferFrom(msg.sender, address(this), collateralWad);
        uint256 received = toman.balanceOf(address(this)) - beforeBalance;
        if (received != collateralWad) revert InexactTokenTransfer(collateralWad, received);

        insuranceBalance += openingFee;
        reservedInsurance += profitReserve;
        uint256 netCollateral = collateralWad - openingFee;
        totalPositionCollateral += netCollateral;
        market.openInterestWad += actualNotionalWad;

        positionId = nextPositionId++;
        positions[positionId] = Position({
            owner: msg.sender,
            marketId: marketId,
            isLong: isLong,
            active: true,
            openedAt: uint64(block.timestamp),
            collateralWad: netCollateral,
            notionalWad: actualNotionalWad,
            baseSizeWad: baseSizeWad,
            entryPriceWad: priceWad,
            fundingIndexAtOpenWad: market.fundingIndexWad,
            reservedProfitWad: profitReserve
        });

        _assertSolvent();
        emit PositionOpened(
            positionId,
            marketId,
            msg.sender,
            isLong,
            actualNotionalWad,
            netCollateral,
            priceWad,
            profitReserve
        );
    }

    /// @notice Close an owned position at the current fresh oracle price.
    function closePosition(uint256 positionId, uint256 minPayoutWad)
        external
        nonReentrant
        returns (uint256 payoutWad)
    {
        Position storage position = _activePosition(positionId);
        if (position.owner != msg.sender) revert NotPositionOwner(positionId, msg.sender);

        Market storage market = _market(position.marketId);
        _accrueMarketFunding(market);
        uint256 priceWad = _validatedSettlementPrice(position.marketId, market);
        Settlement memory settlement =
            _settlePosition(market, position, priceWad, market.config.tradingFeeBps);
        payoutWad = settlement.payoutWad;
        if (payoutWad < minPayoutWad) revert MinimumPayoutNotMet(payoutWad, minPayoutWad);

        if (payoutWad != 0) toman.safeTransfer(msg.sender, payoutWad);
        _assertSolvent();
        emit PositionClosed(
            positionId,
            msg.sender,
            priceWad,
            settlement.realizedPnlWad,
            settlement.fundingPaidWad,
            settlement.feePaidWad,
            payoutWad
        );
    }

    /// @notice Permissionless liquidation below the isolated maintenance-margin threshold.
    /// @dev Emergency pause blocks new exposure but deliberately does not block closes or liquidations.
    function liquidatePosition(uint256 positionId) external nonReentrant returns (uint256 ownerPayoutWad) {
        Position storage position = _activePosition(positionId);
        Market storage market = _market(position.marketId);
        _accrueMarketFunding(market);
        uint256 priceWad = _validatedSettlementPrice(position.marketId, market);

        (uint256 equityWad, uint256 maintenanceMarginWad) =
            _positionEquity(market, position, priceWad, market.fundingIndexWad);
        if (equityWad >= maintenanceMarginWad) {
            revert PositionNotLiquidatable(positionId, equityWad, maintenanceMarginWad);
        }

        Settlement memory settlement = _settlePosition(market, position, priceWad, 0);
        uint256 rewardCap = Math.mulDiv(position.notionalWad, market.config.liquidatorRewardBps, BPS);
        uint256 liquidatorRewardWad = settlement.payoutWad < rewardCap
            ? settlement.payoutWad
            : rewardCap;
        ownerPayoutWad = settlement.payoutWad - liquidatorRewardWad;

        if (liquidatorRewardWad != 0) toman.safeTransfer(msg.sender, liquidatorRewardWad);
        if (ownerPayoutWad != 0) toman.safeTransfer(position.owner, ownerPayoutWad);
        _assertSolvent();

        emit PositionLiquidated(
            positionId,
            position.owner,
            msg.sender,
            priceWad,
            liquidatorRewardWad,
            ownerPayoutWad
        );
    }

    function getMarket(bytes32 marketId) external view returns (Market memory) {
        return _market(marketId);
    }

    function getPositionHealth(uint256 positionId)
        external
        view
        returns (uint256 equityWad, uint256 maintenanceMarginWad, bool liquidatable, uint256 markPriceWad)
    {
        Position storage position = _activePosition(positionId);
        Market storage market = _market(position.marketId);
        markPriceWad = _validatedSettlementPrice(position.marketId, market);
        (equityWad, maintenanceMarginWad) =
            _positionEquity(market, position, markPriceWad, _currentFundingIndex(market));
        liquidatable = equityWad < maintenanceMarginWad;
    }

    /// @notice Return a market's funding index projected to the current block timestamp.
    /// @dev This is a read-only projection; no market storage is modified.
    function getCurrentFundingIndex(bytes32 marketId) external view returns (uint256) {
        Market storage market = _market(marketId);
        return _currentFundingIndex(market);
    }

    /// @notice Return the current accrued financing charge and collateral effect for an active position.
    /// @dev grossFundingDueWad may exceed isolated collateral; fundingPayableWad is capped at that collateral.
    function getPositionFunding(uint256 positionId)
        external
        view
        returns (
            uint256 currentFundingIndexWad,
            uint256 grossFundingDueWad,
            uint256 fundingPayableWad,
            uint256 remainingCollateralWad
        )
    {
        Position storage position = _activePosition(positionId);
        Market storage market = _market(position.marketId);
        currentFundingIndexWad = _currentFundingIndex(market);
        if (currentFundingIndexWad > position.fundingIndexAtOpenWad) {
            grossFundingDueWad = Math.mulDiv(
                position.notionalWad,
                currentFundingIndexWad - position.fundingIndexAtOpenWad,
                WAD
            );
        }
        fundingPayableWad = grossFundingDueWad < position.collateralWad
            ? grossFundingDueWad
            : position.collateralWad;
        remainingCollateralWad = position.collateralWad - fundingPayableWad;
    }

    function _settlePosition(
        Market storage market,
        Position storage position,
        uint256 exitPriceWad,
        uint16 feeBps
    ) internal returns (Settlement memory settlement) {
        settlement.fundingPaidWad = _settleFunding(market, position);
        settlement.realizedPnlWad = _positionPnl(position, exitPriceWad);

        if (settlement.realizedPnlWad > 0) {
            uint256 gain = uint256(settlement.realizedPnlWad);
            if (gain > position.reservedProfitWad) gain = position.reservedProfitWad;
            if (gain > insuranceBalance) revert InsuranceAccountingInvariant();
            insuranceBalance -= gain;
            settlement.payoutWad = position.collateralWad + gain;
        } else if (settlement.realizedPnlWad < 0) {
            uint256 loss = uint256(-settlement.realizedPnlWad);
            if (loss > position.collateralWad) loss = position.collateralWad;
            settlement.realizedLossWad = loss;
            position.collateralWad -= loss;
            totalPositionCollateral -= loss;
            insuranceBalance += loss;
            settlement.payoutWad = position.collateralWad;
        } else {
            settlement.payoutWad = position.collateralWad;
        }

        totalPositionCollateral -= position.collateralWad;
        position.collateralWad = 0;
        reservedInsurance -= position.reservedProfitWad;
        market.openInterestWad -= position.notionalWad;
        position.active = false;

        uint256 fee = Math.mulDiv(position.notionalWad, feeBps, BPS);
        settlement.feePaidWad = settlement.payoutWad < fee ? settlement.payoutWad : fee;
        settlement.payoutWad -= settlement.feePaidWad;
        insuranceBalance += settlement.feePaidWad;
    }

    function _settleFunding(Market storage market, Position storage position)
        internal
        returns (uint256 paidWad)
    {
        uint256 accruedIndex = market.fundingIndexWad;
        if (accruedIndex <= position.fundingIndexAtOpenWad) return 0;

        uint256 due = Math.mulDiv(
            position.notionalWad,
            accruedIndex - position.fundingIndexAtOpenWad,
            WAD
        );
        paidWad = due < position.collateralWad ? due : position.collateralWad;
        position.collateralWad -= paidWad;
        totalPositionCollateral -= paidWad;
        insuranceBalance += paidWad;
        position.fundingIndexAtOpenWad = accruedIndex;
    }

    function _positionEquity(
        Market storage market,
        Position storage position,
        uint256 priceWad,
        uint256 fundingIndexWad
    ) internal view returns (uint256 equityWad, uint256 maintenanceMarginWad) {
        uint256 due;
        if (fundingIndexWad > position.fundingIndexAtOpenWad) {
            due = Math.mulDiv(
                position.notionalWad,
                fundingIndexWad - position.fundingIndexAtOpenWad,
                WAD
            );
        }
        uint256 remainingCollateral = due >= position.collateralWad
            ? 0
            : position.collateralWad - due;
        int256 pnl = _positionPnl(position, priceWad);
        if (pnl > 0) {
            uint256 gain = uint256(pnl);
            if (gain > position.reservedProfitWad) gain = position.reservedProfitWad;
            equityWad = remainingCollateral + gain;
        } else if (pnl < 0) {
            uint256 loss = uint256(-pnl);
            equityWad = loss >= remainingCollateral ? 0 : remainingCollateral - loss;
        } else {
            equityWad = remainingCollateral;
        }
        maintenanceMarginWad = Math.mulDiv(
            position.notionalWad,
            market.config.maintenanceMarginBps,
            BPS
        );
    }

    function _positionPnl(Position storage position, uint256 exitPriceWad)
        internal
        view
        returns (int256 pnlWad)
    {
        uint256 exitNotional = Math.mulDiv(position.baseSizeWad, exitPriceWad, WAD);
        uint256 difference = exitNotional >= position.notionalWad
            ? exitNotional - position.notionalWad
            : position.notionalWad - exitNotional;
        if (difference > uint256(type(int256).max)) revert PnlOverflow();

        int256 delta = int256(difference);
        bool priceUp = exitNotional >= position.notionalWad;
        if (position.isLong) return priceUp ? delta : -delta;
        return priceUp ? -delta : delta;
    }

    function _validatedSettlementPrice(bytes32 marketId, Market storage market)
        internal
        view
        returns (uint256 priceWad)
    {
        if (!market.circuitBroken) return _validatedPrice(marketId, market);
        EmergencySettlementPrice memory emergencyPrice = emergencySettlementPrices[marketId];
        if (emergencyPrice.priceWad == 0) revert EmergencySettlementPriceUnavailable(marketId);
        if (block.timestamp > emergencyPrice.validUntil) {
            revert EmergencySettlementPriceExpired(marketId, emergencyPrice.validUntil);
        }
        return emergencyPrice.priceWad;
    }

    function _validatedPrice(bytes32 marketId, Market storage market)
        internal
        view
        returns (uint256 priceWad)
    {
        if (market.circuitBroken) revert MarketCircuitBroken(marketId);
        if (market.lastMarkPriceWad == 0) revert PriceReferenceNotInitialized(marketId);
        uint64 observedAt;
        (priceWad, observedAt) = priceOracle.getPrice(market.config.pricePairId);
        if (priceWad == 0 || observedAt > block.timestamp) revert InvalidMarket();

        uint256 delta = priceWad > market.lastMarkPriceWad
            ? priceWad - market.lastMarkPriceWad
            : market.lastMarkPriceWad - priceWad;
        uint256 deviation = Math.mulDiv(delta, BPS, market.lastMarkPriceWad);
        if (deviation > market.config.maxOracleDeviationBps) {
            revert OracleDeviationExceeded(deviation, market.config.maxOracleDeviationBps);
        }
    }

    function _accrueMarketFunding(Market storage market) internal {
        market.fundingIndexWad = _currentFundingIndex(market);
        market.fundingUpdatedAt = uint64(block.timestamp);
    }

    function _currentFundingIndex(Market storage market) internal view returns (uint256) {
        if (market.fundingUpdatedAt == 0 || market.config.fundingRateBpsPerHour == 0) {
            return market.fundingIndexWad;
        }
        uint256 elapsed = block.timestamp - market.fundingUpdatedAt;
        uint256 rate = market.config.fundingRateBpsPerHour;
        uint256 increment = Math.mulDiv(rate * elapsed, WAD, BPS * 1 hours);
        return market.fundingIndexWad + increment;
    }

    function _market(bytes32 marketId) internal view returns (Market storage market) {
        market = _markets[marketId];
        if (market.config.pricePairId == bytes32(0)) revert InvalidMarket();
    }

    function _activePosition(uint256 positionId) internal view returns (Position storage position) {
        position = positions[positionId];
        if (!position.active || position.owner == address(0)) revert PositionNotFound(positionId);
    }

    function _assertSolvent() internal view {
        if (toman.balanceOf(address(this)) < insuranceBalance + totalPositionCollateral) {
            revert InsuranceAccountingInvariant();
        }
        if (insuranceBalance < reservedInsurance) revert InsuranceAccountingInvariant();
    }
}
