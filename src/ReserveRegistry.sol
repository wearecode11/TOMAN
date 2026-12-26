// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TomanPricing} from "./libraries/TomanPricing.sol";

interface ITomanSupply {
    function totalSupply() external view returns (uint256);
}

interface IReservePriceOracle {
    function getPrice(bytes32 pairId) external view returns (uint256 priceWad, uint64 observedAt);
}

interface IERC20ReserveMetadata {
    function decimals() external view returns (uint8);
}

/// @title ReserveRegistry
/// @notice Asset-by-asset reserve ledger with oracle valuation, haircuts, concentration limits and issuance caps.
/// @dev Reserve quantities are attested off-chain custody figures. Evidence hashes are audit references,
///      not cryptographic proof that a bank or custodian holds the reported assets.
contract ReserveRegistry is AccessControl {
    bytes32 public constant ATTESTOR_ROLE = keccak256("ATTESTOR_ROLE");
    bytes32 public constant REDEMPTION_CONTROLLER_ROLE = keccak256("REDEMPTION_CONTROLLER_ROLE");

    bytes32 public constant IRR = keccak256("IRR");
    bytes32 public constant USDT = keccak256("USDT");
    bytes32 public constant DAI = keccak256("DAI");
    bytes32 public constant DOTO = keccak256("DOTO");

    bytes32 public constant IRR_PER_USDT = keccak256("IRR_PER_USDT");
    bytes32 public constant IRR_PER_DAI = keccak256("IRR_PER_DAI");
    bytes32 public constant USDT_PER_DOTO = keccak256("USDT_PER_DOTO");

    uint256 public constant BPS = 10_000;
    uint8 public constant MAX_ASSETS = 16;
    uint256 public constant IRR_PER_TOMAN = 1_000;
    uint256 private constant WAD = 1e18;
    uint32 public constant MAX_REPORT_AGE_SECONDS = 30 days;

    enum AssetKind {
        Offchain,
        ERC20,
        Native
    }

    struct AssetConfig {
        AssetKind kind;
        address assetAddress;
        uint8 decimals;
        uint16 haircutBps;
        uint16 maxConcentrationBps;
        uint32 maxPriceAgeSeconds;
        uint32 maxReportAgeSeconds;
        uint256 maxQuantity;
        uint256 maxEligibleValueIrrWad;
        bytes32 pricePairId;
        bool enabled;
    }

    struct AssetBalance {
        uint256 quantity;
        uint64 updatedAt;
        bytes32 lastReportId;
    }

    struct ReserveReport {
        address attestor;
        uint64 timestamp;
        bytes32 assetId;
        bool increase;
        uint256 amount;
        bytes32 evidenceHash;
    }

    struct RedemptionReservation {
        bytes32 assetId;
        uint256 amount;
        bool active;
    }

    ITomanSupply public immutable token;
    IReservePriceOracle public priceOracle;
    uint256 public aggregateReserveCapIrrWad;

    bytes32[] private _assetIds;
    mapping(bytes32 assetId => bool configured) public isAssetConfigured;
    mapping(bytes32 assetId => AssetConfig config) public assetConfig;
    mapping(bytes32 assetId => AssetBalance balance) public assetBalances;
    mapping(bytes32 reportId => ReserveReport report) public reports;
    mapping(bytes32 redemptionId => RedemptionReservation reservation) public redemptionReservations;
    mapping(bytes32 assetId => uint256 amount) public reservedRedemptionQuantity;

    error ZeroAddress();
    error InvalidOracle();
    error ZeroAmount();
    error InvalidAsset(bytes32 assetId);
    error InvalidAssetConfig();
    error InvalidAssetMetadata(address assetAddress, uint8 configuredDecimals);
    error TooManyAssets();
    error DuplicateReport(bytes32 reportId);
    error InvalidReport();
    error PriceOracleNotConfigured();
    error InvalidPrice(bytes32 pairId);
    error StalePrice(bytes32 pairId, uint64 observedAt);
    error StaleReserveReport(bytes32 assetId, uint64 updatedAt, uint32 maxAgeSeconds);
    error FutureReserveReport(bytes32 assetId, uint64 observedAt);
    error AssetDisabled(bytes32 assetId);
    error AssetQuantityCapExceeded(bytes32 assetId, uint256 proposed, uint256 maximum);
    error InsufficientAssetQuantity(bytes32 assetId, uint256 requested, uint256 available);
    error ConcentrationLimitExceeded(bytes32 assetId, uint256 eligibleValueIrrWad, uint256 maximumValueIrrWad);
    error AggregateCapNotConfigured();
    error InsufficientBackingAfterReduction(uint256 proposedBackingToman, uint256 outstandingSupply);
    error AssetIdentityImmutable(bytes32 assetId);
    error AssetSpecificRedemptionRequired();
    error InvalidRedemptionId();
    error RedemptionReservationExists(bytes32 redemptionId);
    error UnknownRedemptionReservation(bytes32 redemptionId);
    error RedemptionReservationMismatch(bytes32 redemptionId);
    error InsufficientRedemptionLiquidity(bytes32 assetId, uint256 requested, uint256 available);

    event PriceOracleChanged(address indexed previousOracle, address indexed newOracle);
    event AggregateReserveCapChanged(uint256 previousCapIrrWad, uint256 newCapIrrWad);
    event AssetConfigured(bytes32 indexed assetId, bytes32 configHash);
    event AssetBalanceChanged(
        bytes32 indexed reportId,
        bytes32 indexed assetId,
        bool increase,
        uint256 amount,
        uint256 newQuantity,
        bytes32 evidenceHash,
        address indexed attestor
    );
    event ReserveBalanceReconciled(
        bytes32 indexed reportId,
        bytes32 indexed assetId,
        uint256 previousQuantity,
        uint256 verifiedQuantity,
        uint64 attestedAt,
        bytes32 evidenceHash,
        address indexed attestor
    );
    event RedemptionBackingReserved(
        bytes32 indexed redemptionId,
        bytes32 indexed assetId,
        uint256 amount,
        uint256 totalReserved
    );
    event RedemptionBackingReleased(
        bytes32 indexed redemptionId,
        bytes32 indexed assetId,
        uint256 amount,
        uint256 remainingReserved
    );
    event RedemptionBackingConsumed(
        bytes32 indexed redemptionId,
        bytes32 indexed assetId,
        uint256 amount,
        uint256 remainingQuantity,
        bytes32 evidenceHash
    );

    constructor(address admin, address tokenAddress, address initialAttestor) {
        if (admin == address(0) || tokenAddress == address(0) || initialAttestor == address(0)) {
            revert ZeroAddress();
        }
        token = ITomanSupply(tokenAddress);
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ATTESTOR_ROLE, initialAttestor);
    }

    /// @notice Set or rotate the source-aware price oracle. In production this role belongs to the timelock.
    function setPriceOracle(address oracle) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (oracle == address(0)) revert ZeroAddress();
        if (oracle.code.length == 0) revert InvalidOracle();
        address previous = address(priceOracle);
        priceOracle = IReservePriceOracle(oracle);
        emit PriceOracleChanged(previous, oracle);
        _assertSolvent();
    }

    /// @notice Set the maximum aggregate eligible reserve value counted for issuance, denominated in IRR WAD.
    function setAggregateReserveCap(uint256 capIrrWad) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (capIrrWad == 0) revert AggregateCapNotConfigured();
        uint256 previous = aggregateReserveCapIrrWad;
        aggregateReserveCapIrrWad = capIrrWad;
        emit AggregateReserveCapChanged(previous, capIrrWad);
        _assertSolvent();
    }

    /// @notice Add or update an asset's risk policy. Asset identity cannot change while a balance is recorded.
    function configureAsset(bytes32 assetId, AssetConfig calldata config)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        _validateAssetConfig(assetId, config);
        AssetBalance memory balance = assetBalances[assetId];
        if (isAssetConfigured[assetId] && balance.quantity != 0) {
            AssetConfig memory previous = assetConfig[assetId];
            if (
                previous.kind != config.kind ||
                previous.assetAddress != config.assetAddress ||
                previous.decimals != config.decimals ||
                previous.pricePairId != config.pricePairId
            ) revert AssetIdentityImmutable(assetId);
        }

        if (!isAssetConfigured[assetId]) {
            if (_assetIds.length >= MAX_ASSETS) revert TooManyAssets();
            isAssetConfigured[assetId] = true;
            _assetIds.push(assetId);
        }
        assetConfig[assetId] = config;
        emit AssetConfigured(assetId, keccak256(abi.encode(config)));
        _assertSolvent();
    }

    /// @notice Record newly received and independently reconciled reserve quantity.
    function recordAssetIncrease(bytes32 reportId, bytes32 assetId, uint256 amount, bytes32 evidenceHash)
        external
        onlyRole(ATTESTOR_ROLE)
    {
        _validateNewReport(reportId, amount, evidenceHash);
        if (!isAssetConfigured[assetId]) revert InvalidAsset(assetId);
        AssetConfig memory config = assetConfig[assetId];
        if (!config.enabled) revert AssetDisabled(assetId);

        AssetBalance storage balance = assetBalances[assetId];
        uint256 proposed = balance.quantity + amount;
        if (proposed > config.maxQuantity) {
            revert AssetQuantityCapExceeded(assetId, proposed, config.maxQuantity);
        }

        balance.quantity = proposed;
        balance.updatedAt = uint64(block.timestamp);
        balance.lastReportId = reportId;
        reports[reportId] = ReserveReport({
            attestor: msg.sender,
            timestamp: uint64(block.timestamp),
            assetId: assetId,
            increase: true,
            amount: amount,
            evidenceHash: evidenceHash
        });

        // Always record an independently attested custody movement. If eligible backing
        // falls below supply, availableBacking() becomes zero and issuance fails closed;
        // reverting the report would leave the old, overstated balance on-chain.
        emit AssetBalanceChanged(reportId, assetId, true, amount, proposed, evidenceHash, msg.sender);
    }

    /// @notice Reconcile the complete off-chain custody balance and refresh its attestation timestamp.
    /// @dev This is the heartbeat path for an unchanged quantity; it never lowers a redemption-locked amount.
    function reconcileAssetBalance(bytes32 reportId, bytes32 assetId, uint256 verifiedQuantity, bytes32 evidenceHash)
        external
        onlyRole(ATTESTOR_ROLE)
    {
        _reconcileAssetBalance(reportId, assetId, verifiedQuantity, evidenceHash, uint64(block.timestamp));
    }

    /// @notice Reconcile a complete balance using the exact observation time approved by the attestation quorum.
    /// @dev A delayed signature must never refresh an old custody snapshot to the submission block timestamp.
    function reconcileAssetBalanceAt(
        bytes32 reportId,
        bytes32 assetId,
        uint256 verifiedQuantity,
        bytes32 evidenceHash,
        uint64 observedAt
    ) external onlyRole(ATTESTOR_ROLE) {
        if (observedAt > block.timestamp) revert FutureReserveReport(assetId, observedAt);
        if (!isAssetConfigured[assetId]) revert InvalidAsset(assetId);
        uint32 maxAge = assetConfig[assetId].maxReportAgeSeconds;
        if (block.timestamp - observedAt > maxAge) {
            revert StaleReserveReport(assetId, observedAt, maxAge);
        }
        _reconcileAssetBalance(reportId, assetId, verifiedQuantity, evidenceHash, observedAt);
    }

    function _reconcileAssetBalance(
        bytes32 reportId,
        bytes32 assetId,
        uint256 verifiedQuantity,
        bytes32 evidenceHash,
        uint64 observedAt
    ) internal {
        _validateReportIdentity(reportId, evidenceHash);
        if (!isAssetConfigured[assetId]) revert InvalidAsset(assetId);
        AssetConfig memory config = assetConfig[assetId];
        if (verifiedQuantity > config.maxQuantity) {
            revert AssetQuantityCapExceeded(assetId, verifiedQuantity, config.maxQuantity);
        }

        uint256 reserved = reservedRedemptionQuantity[assetId];
        if (verifiedQuantity < reserved) {
            revert InsufficientAssetQuantity(assetId, reserved, verifiedQuantity);
        }

        AssetBalance storage balance = assetBalances[assetId];
        uint256 previousQuantity = balance.quantity;
        bool increase = verifiedQuantity >= previousQuantity;
        uint256 delta = increase ? verifiedQuantity - previousQuantity : previousQuantity - verifiedQuantity;
        balance.quantity = verifiedQuantity;
        balance.updatedAt = observedAt;
        balance.lastReportId = reportId;
        reports[reportId] = ReserveReport({
            attestor: msg.sender,
            timestamp: observedAt,
            assetId: assetId,
            increase: increase,
            amount: delta,
            evidenceHash: evidenceHash
        });

        // Reserve reporting must reflect the attested quantity even when the new snapshot
        // reveals a shortfall. availableBacking() gates future issuance; it must not preserve
        // an obsolete higher balance by reverting a truthful reconciliation.
        emit ReserveBalanceReconciled(
            reportId, assetId, previousQuantity, verifiedQuantity, observedAt, evidenceHash, msg.sender
        );
    }

    /// @notice Record reserve leaving custody or a verified downward reconciliation.
    /// @dev True custody reductions are never hidden by a solvency revert. A resulting shortfall
    ///      drives availableBacking() to zero and prevents new issuance until backing is restored.
    function recordAssetDecrease(bytes32 reportId, bytes32 assetId, uint256 amount, bytes32 evidenceHash)
        external
        onlyRole(ATTESTOR_ROLE)
    {
        _validateNewReport(reportId, amount, evidenceHash);
        if (!isAssetConfigured[assetId]) revert InvalidAsset(assetId);

        AssetBalance storage balance = assetBalances[assetId];
        uint256 available = balance.quantity - reservedRedemptionQuantity[assetId];
        if (amount > available) {
            revert InsufficientAssetQuantity(assetId, amount, available);
        }

        uint256 proposed = balance.quantity - amount;
        balance.quantity = proposed;
        balance.updatedAt = uint64(block.timestamp);
        balance.lastReportId = reportId;
        reports[reportId] = ReserveReport({
            attestor: msg.sender,
            timestamp: uint64(block.timestamp),
            assetId: assetId,
            increase: false,
            amount: amount,
            evidenceHash: evidenceHash
        });

        emit AssetBalanceChanged(reportId, assetId, false, amount, proposed, evidenceHash, msg.sender);
    }

    /// @notice Current reserve valuation before the global issuance cap is applied.
    function aggregateEligibleBackingIrrWad() public view returns (uint256 totalIrrWad) {
        uint256[] memory values = new uint256[](_assetIds.length);
        for (uint256 i; i < _assetIds.length; ++i) {
            bytes32 assetId = _assetIds[i];
            AssetConfig memory config = assetConfig[assetId];
            if (!config.enabled || assetBalances[assetId].quantity == 0) continue;
            (,, uint256 eligibleValue,) = assetValuation(assetId);
            values[i] = eligibleValue;
            totalIrrWad += eligibleValue;
        }

        if (totalIrrWad != 0) {
            for (uint256 i; i < _assetIds.length; ++i) {
                uint256 value = values[i];
                if (value == 0) continue;
                AssetConfig memory config = assetConfig[_assetIds[i]];
                uint256 maximum = Math.mulDiv(totalIrrWad, config.maxConcentrationBps, BPS);
                if (value > maximum) {
                    revert ConcentrationLimitExceeded(_assetIds[i], value, maximum);
                }
            }
        }
    }

    /// @notice Aggregate eligible backing counted for issuance, in 18-decimal IRR units.
    function eligibleBackingIrrWad() public view returns (uint256) {
        if (aggregateReserveCapIrrWad == 0) revert AggregateCapNotConfigured();
        uint256 total = aggregateEligibleBackingIrrWad();
        return total < aggregateReserveCapIrrWad ? total : aggregateReserveCapIrrWad;
    }

    /// @notice Asset-specific price and eligible value, all values in IRR WAD except native quantity.
    function assetValuation(bytes32 assetId)
        public
        view
        returns (uint256 irrPerAssetWad, uint256 grossValueIrrWad, uint256 eligibleValueIrrWad, uint64 observedAt)
    {
        if (!isAssetConfigured[assetId]) revert InvalidAsset(assetId);
        AssetConfig memory config = assetConfig[assetId];
        if (!config.enabled) revert AssetDisabled(assetId);
        uint256 quantity = assetBalances[assetId].quantity;
        if (quantity == 0) return (0, 0, 0, 0);
        _requireFreshReserveReport(assetId);

        (irrPerAssetWad, observedAt) = _pricePerAsset(assetId, config);

        grossValueIrrWad = TomanPricing.eligibleReserveValueIrrWad(
            quantity, config.decimals, irrPerAssetWad, 0
        );
        uint256 afterHaircut = TomanPricing.eligibleReserveValueIrrWad(
            quantity, config.decimals, irrPerAssetWad, config.haircutBps
        );
        eligibleValueIrrWad = afterHaircut < config.maxEligibleValueIrrWad
            ? afterHaircut
            : config.maxEligibleValueIrrWad;
    }

    /// @notice Issuance capacity expressed in TOMAN token base units (1 TOMAN = 1,000 IRR).
    function availableBacking() public view returns (uint256) {
        uint256 backingToman = verifiedBacking();
        uint256 supply = token.totalSupply();
        if (supply >= backingToman) return 0;
        return backingToman - supply;
    }

    /// @notice Eligible reserve backing counted for issuance, converted to TOMAN base units.
    function verifiedBacking() public view returns (uint256) {
        return eligibleBackingIrrWad() / IRR_PER_TOMAN;
    }

    function isFullyBacked() external view returns (bool) {
        return verifiedBacking() >= token.totalSupply();
    }

    function assetCount() external view returns (uint256) {
        return _assetIds.length;
    }

    function assetIdAt(uint256 index) external view returns (bytes32) {
        return _assetIds[index];
    }

    /// @notice Quote the exact payout amount for a TOMAN redemption using a fresh reserve price.
    /// @dev Rounds down to the payout asset's smallest unit. Price orientation is IRR per whole asset.
    function quoteRedemptionPayout(bytes32 assetId, uint256 tomanAmount)
        external
        view
        returns (uint256 payoutAmount, uint256 irrPerAssetWad, uint64 observedAt)
    {
        if (tomanAmount == 0) revert ZeroAmount();
        if (!isAssetConfigured[assetId]) revert InvalidAsset(assetId);
        AssetConfig memory config = assetConfig[assetId];
        if (!config.enabled) revert AssetDisabled(assetId);
        _requireFreshReserveReport(assetId);

        (irrPerAssetWad, observedAt) = _pricePerAsset(assetId, config);
        payoutAmount = Math.mulDiv(
            tomanAmount,
            IRR_PER_TOMAN * (10 ** config.decimals),
            irrPerAssetWad
        );
        if (payoutAmount == 0) revert ZeroAmount();

        uint256 available = availableAssetQuantity(assetId);
        if (payoutAmount > available) {
            revert InsufficientRedemptionLiquidity(assetId, payoutAmount, available);
        }
    }

    /// @notice Lock a previously quoted reserve quantity so pending redemptions cannot overbook custody.
    function reserveRedemptionBacking(bytes32 redemptionId, bytes32 assetId, uint256 amount)
        external
        onlyRole(REDEMPTION_CONTROLLER_ROLE)
    {
        if (redemptionId == bytes32(0)) revert InvalidRedemptionId();
        if (amount == 0) revert ZeroAmount();
        if (redemptionReservations[redemptionId].active) {
            revert RedemptionReservationExists(redemptionId);
        }
        if (!isAssetConfigured[assetId]) revert InvalidAsset(assetId);
        AssetConfig memory config = assetConfig[assetId];
        if (!config.enabled) revert AssetDisabled(assetId);
        _requireFreshReserveReport(assetId);

        uint256 available = availableAssetQuantity(assetId);
        if (amount > available) {
            revert InsufficientRedemptionLiquidity(assetId, amount, available);
        }

        redemptionReservations[redemptionId] = RedemptionReservation({
            assetId: assetId,
            amount: amount,
            active: true
        });
        reservedRedemptionQuantity[assetId] += amount;
        emit RedemptionBackingReserved(
            redemptionId,
            assetId,
            amount,
            reservedRedemptionQuantity[assetId]
        );
    }

    /// @notice Release a reserve lock when the redemption is cancelled, rejected or expired.
    function releaseRedemptionBacking(bytes32 redemptionId)
        external
        onlyRole(REDEMPTION_CONTROLLER_ROLE)
    {
        RedemptionReservation memory reservation = redemptionReservations[redemptionId];
        if (!reservation.active) revert UnknownRedemptionReservation(redemptionId);

        reservedRedemptionQuantity[reservation.assetId] -= reservation.amount;
        delete redemptionReservations[redemptionId];

        emit RedemptionBackingReleased(
            redemptionId,
            reservation.assetId,
            reservation.amount,
            reservedRedemptionQuantity[reservation.assetId]
        );
    }

    /// @notice Consume the exact locked asset quantity after threshold-attested payout completion.
    /// @dev Called in the same transaction as TOMAN burn; any failure reverts both operations.
    function consumeRedemptionBacking(
        bytes32 redemptionId,
        bytes32 assetId,
        uint256 amount,
        bytes32 payoutReferenceHash
    ) external onlyRole(REDEMPTION_CONTROLLER_ROLE) {
        if (payoutReferenceHash == bytes32(0)) revert InvalidReport();
        RedemptionReservation memory reservation = redemptionReservations[redemptionId];
        if (!reservation.active) revert UnknownRedemptionReservation(redemptionId);
        if (reservation.assetId != assetId || reservation.amount != amount) {
            revert RedemptionReservationMismatch(redemptionId);
        }

        AssetBalance storage balance = assetBalances[assetId];
        if (amount > balance.quantity) {
            revert InsufficientAssetQuantity(assetId, amount, balance.quantity);
        }

        bytes32 reportId = keccak256(abi.encode("TOMAN_REDEMPTION", address(this), redemptionId));
        if (reports[reportId].attestor != address(0)) revert DuplicateReport(reportId);

        balance.quantity -= amount;
        // A protocol redemption consumes a previously attested, locked quantity; it is not a new
        // off-chain custody attestation and must not renew the timestamp for the remaining balance.
        balance.lastReportId = reportId;
        reservedRedemptionQuantity[assetId] -= amount;
        delete redemptionReservations[redemptionId];
        reports[reportId] = ReserveReport({
            attestor: msg.sender,
            timestamp: uint64(block.timestamp),
            assetId: assetId,
            increase: false,
            amount: amount,
            evidenceHash: payoutReferenceHash
        });

        // Do not re-run the fresh-reserve issuance invariant here: the external payout is already
        // threshold-attested and the exact reserved quantity is consumed atomically with TOMAN burn.
        // Any stale residual reserve remains unusable for issuance/quotes until the attestor reconciles it.
        emit RedemptionBackingConsumed(
            redemptionId,
            assetId,
            amount,
            balance.quantity,
            payoutReferenceHash
        );
    }

    /// @notice Quantity not already locked for pending redemptions.
    function availableAssetQuantity(bytes32 assetId) public view returns (uint256) {
        uint256 quantity = assetBalances[assetId].quantity;
        uint256 reserved = reservedRedemptionQuantity[assetId];
        return quantity > reserved ? quantity - reserved : 0;
    }

    function _pricePerAsset(bytes32 assetId, AssetConfig memory config)
        internal
        view
        returns (uint256 irrPerAssetWad, uint64 observedAt)
    {
        if (assetId == IRR) {
            return (WAD, 0);
        }
        if (assetId == USDT || assetId == DAI) {
            return _readFreshPrice(config.pricePairId, config.maxPriceAgeSeconds);
        }
        if (assetId == DOTO) {
            (uint256 usdtPerDotoWad, uint64 dotoObservedAt) =
                _readFreshPrice(USDT_PER_DOTO, config.maxPriceAgeSeconds);
            (uint256 irrPerUsdtWad, uint64 usdtObservedAt) =
                _readFreshPrice(IRR_PER_USDT, config.maxPriceAgeSeconds);
            irrPerAssetWad = Math.mulDiv(usdtPerDotoWad, irrPerUsdtWad, WAD);
            observedAt = dotoObservedAt < usdtObservedAt ? dotoObservedAt : usdtObservedAt;
            if (irrPerAssetWad == 0) revert InvalidPrice(config.pricePairId);
            return (irrPerAssetWad, observedAt);
        }
        revert InvalidAsset(assetId);
    }

    function _readFreshPrice(bytes32 pairId, uint32 maxAgeSeconds)
        internal
        view
        returns (uint256 priceWad, uint64 observedAt)
    {
        if (address(priceOracle) == address(0)) revert PriceOracleNotConfigured();
        (priceWad, observedAt) = priceOracle.getPrice(pairId);
        if (priceWad == 0 || observedAt == 0 || observedAt > block.timestamp) {
            revert InvalidPrice(pairId);
        }
        if (block.timestamp - observedAt > maxAgeSeconds) revert StalePrice(pairId, observedAt);
    }

    function _validateAssetConfig(bytes32 assetId, AssetConfig calldata config) internal view {
        if (
            assetId != IRR && assetId != USDT && assetId != DAI && assetId != DOTO
        ) revert InvalidAsset(assetId);
        if (
            config.decimals > 36 ||
            config.haircutBps > BPS ||
            config.maxConcentrationBps == 0 ||
            config.maxConcentrationBps > BPS ||
            config.maxReportAgeSeconds == 0 ||
            config.maxReportAgeSeconds > MAX_REPORT_AGE_SECONDS ||
            config.maxQuantity == 0 ||
            config.maxEligibleValueIrrWad == 0
        ) revert InvalidAssetConfig();

        if (assetId == IRR) {
            if (
                config.kind != AssetKind.Offchain ||
                config.assetAddress != address(0) ||
                config.decimals != 0 ||
                config.pricePairId != bytes32(0) ||
                config.maxPriceAgeSeconds != 0
            ) revert InvalidAssetConfig();
        } else if (assetId == USDT) {
            if (
                config.kind != AssetKind.ERC20 ||
                config.assetAddress == address(0) ||
                config.pricePairId != IRR_PER_USDT ||
                config.maxPriceAgeSeconds == 0
            ) revert InvalidAssetConfig();
        } else if (assetId == DAI) {
            if (
                config.kind != AssetKind.ERC20 ||
                config.assetAddress == address(0) ||
                config.pricePairId != IRR_PER_DAI ||
                config.maxPriceAgeSeconds == 0
            ) revert InvalidAssetConfig();
        } else {
            if (
                (config.kind == AssetKind.Offchain) ||
                (config.kind == AssetKind.Native && config.assetAddress != address(0)) ||
                (config.kind == AssetKind.ERC20 && config.assetAddress == address(0)) ||
                config.pricePairId != USDT_PER_DOTO ||
                config.maxPriceAgeSeconds == 0
            ) revert InvalidAssetConfig();
        }

        // Decimal precision is part of the reserve valuation. Never trust a manually
        // supplied ERC-20 decimal count when the token contract can report its metadata.
        if (config.kind == AssetKind.ERC20) {
            if (config.assetAddress.code.length == 0) {
                revert InvalidAssetMetadata(config.assetAddress, config.decimals);
            }
            try IERC20ReserveMetadata(config.assetAddress).decimals() returns (uint8 actualDecimals) {
                if (actualDecimals != config.decimals) {
                    revert InvalidAssetMetadata(config.assetAddress, config.decimals);
                }
            } catch {
                revert InvalidAssetMetadata(config.assetAddress, config.decimals);
            }
        }
    }

    function _requireFreshReserveReport(bytes32 assetId) internal view {
        AssetBalance memory balance = assetBalances[assetId];
        if (balance.quantity == 0) return;
        uint32 maxAgeSeconds = assetConfig[assetId].maxReportAgeSeconds;
        if (
            maxAgeSeconds == 0 ||
            balance.updatedAt == 0 ||
            block.timestamp > uint256(balance.updatedAt) + maxAgeSeconds
        ) revert StaleReserveReport(assetId, balance.updatedAt, maxAgeSeconds);
    }

    function _validateReportIdentity(bytes32 reportId, bytes32 evidenceHash) internal view {
        if (reportId == bytes32(0) || evidenceHash == bytes32(0)) revert InvalidReport();
        if (reports[reportId].attestor != address(0)) revert DuplicateReport(reportId);
    }

    function _validateNewReport(bytes32 reportId, uint256 amount, bytes32 evidenceHash) internal view {
        _validateReportIdentity(reportId, evidenceHash);
        if (amount == 0) revert ZeroAmount();
    }

    function _assertSolvent() internal view {
        // Always evaluate configured reserves, even before the first mint. This enforces
        // oracle freshness and concentration before issuance. During bootstrap, the global
        // cap may not yet be configured; issuance views remain disabled until it is set.
        uint256 backingIrrWad = aggregateReserveCapIrrWad == 0
            ? aggregateEligibleBackingIrrWad()
            : eligibleBackingIrrWad();
        uint256 backingToman = backingIrrWad / IRR_PER_TOMAN;
        uint256 supply = token.totalSupply();
        if (backingToman < supply) {
            revert InsufficientBackingAfterReduction(backingToman, supply);
        }
    }
}
