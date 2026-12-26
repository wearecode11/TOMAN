// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {OracleRegistry} from "./OracleRegistry.sol";

/// @title TomanPriceOracle
/// @notice EIP-712 signed, source-aware price aggregation with freshness and circuit-breaker controls.
/// @dev Provider adapters run off-chain. This contract never fetches HTTP data and never treats a
///      signed report as proof that the upstream exchange itself is honest or independently verified.
contract TomanPriceOracle is AccessControl, EIP712 {
    bytes32 public constant PRICE_ADMIN_ROLE = keccak256("PRICE_ADMIN_ROLE");
    uint8 public constant MAX_SOURCES_PER_UPDATE = 16;
    uint256 public constant BPS = 10_000;

    bytes32 private constant PRICE_REPORT_TYPEHASH = keccak256(
        "PriceReport(bytes32 reportId,bytes32 pairId,bytes32 sourceId,uint256 priceWad,uint64 observedAt,uint64 validUntil,uint64 nonce)"
    );

    bytes32 public constant IRR_PER_USDT = keccak256("IRR_PER_USDT");
    bytes32 public constant IRR_PER_DAI = keccak256("IRR_PER_DAI");
    bytes32 public constant IRR_PER_DOTO = keccak256("IRR_PER_DOTO");
    bytes32 public constant USDT_PER_DOTO = keccak256("USDT_PER_DOTO");

    struct PairConfig {
        bool enabled;
        uint8 minSources;
        uint32 maxAge;
        uint32 maxFutureSkew;
        uint16 maxDeviationBps;
    }

    struct PriceReport {
        bytes32 reportId;
        bytes32 pairId;
        bytes32 sourceId;
        uint256 priceWad;
        uint64 observedAt;
        uint64 validUntil;
        uint64 nonce;
    }

    struct SourceObservation {
        uint256 priceWad;
        uint64 observedAt;
        uint64 validUntil;
        uint64 nonce;
    }

    OracleRegistry public immutable oracleRegistry;
    mapping(bytes32 pairId => PairConfig config) public pairConfig;
    mapping(bytes32 pairId => uint256 priceWad) public lastPriceWad;
    mapping(bytes32 pairId => uint64 observedAt) public lastObservedAt;
    mapping(bytes32 pairId => bool active) public circuitBroken;
    mapping(bytes32 reportId => bool used) public consumedReportIds;
    mapping(bytes32 pairId => mapping(bytes32 sourceId => uint64 nonce)) public lastSourceNonce;
    mapping(bytes32 pairId => mapping(address signer => bytes32 sourceId)) public signerSourceBinding;
    mapping(bytes32 pairId => mapping(bytes32 sourceId => SourceObservation observation))
        public latestSourceObservation;

    error ZeroAddress();
    error InvalidPair();
    error InvalidPairConfig();
    error PairDisabled(bytes32 pairId);
    error CircuitBreakerActive(bytes32 pairId);
    error TooManySources(uint256 supplied);
    error InsufficientSources(uint256 supplied, uint256 required);
    error ReportArrayLengthMismatch();
    error InvalidReport();
    error DuplicateReport(bytes32 reportId);
    error SourcesNotStrictlyAscending();
    error InvalidSourceNonce(bytes32 sourceId, uint64 supplied, uint64 previous);
    error SignatureCountMismatch();
    error InvalidPriceSignature(address expected, address recovered);
    error DuplicateSignerAcrossSources(address signer);
    error SignerBoundToDifferentSource(address signer, bytes32 existingSource, bytes32 submittedSource);
    error PriceStale(bytes32 pairId, uint64 observedAt);
    error PriceNotAvailable(bytes32 pairId);
    error PriceDeviationExceeded(uint256 deviationBps, uint256 maximumBps);

    event PairConfigChanged(
        bytes32 indexed pairId,
        bool enabled,
        uint8 minSources,
        uint32 maxAge,
        uint32 maxFutureSkew,
        uint16 maxDeviationBps
    );
    event SourcePriceObserved(
        bytes32 indexed pairId,
        bytes32 indexed sourceId,
        bytes32 indexed reportId,
        uint256 priceWad,
        uint64 observedAt,
        uint64 nonce
    );
    event PriceAccepted(
        bytes32 indexed pairId,
        uint256 medianPriceWad,
        uint64 oldestObservedAt,
        uint8 sourceCount
    );
    event PriceCircuitBreakerTriggered(
        bytes32 indexed pairId,
        uint256 previousPriceWad,
        uint256 proposedPriceWad,
        uint256 deviationBps
    );
    event CircuitBreakerReset(bytes32 indexed pairId, address indexed admin);

    constructor(address admin, address priceAdmin, OracleRegistry registry)
        EIP712("TOMAN Price Oracle", "1")
    {
        if (admin == address(0) || priceAdmin == address(0) || address(registry) == address(0)) {
            revert ZeroAddress();
        }
        oracleRegistry = registry;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PRICE_ADMIN_ROLE, priceAdmin);
    }

    /// @notice Claim type used in OracleRegistry for a particular provider and pair.
    /// @dev Signer quorum is scoped to the exact pair/source combination.
    function sourceClaimType(bytes32 pairId, bytes32 sourceId) public pure returns (bytes32) {
        return keccak256(abi.encode("TOMAN_PRICE_SOURCE_V1", pairId, sourceId));
    }

    function digest(PriceReport calldata report) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                PRICE_REPORT_TYPEHASH,
                report.reportId,
                report.pairId,
                report.sourceId,
                report.priceWad,
                report.observedAt,
                report.validUntil,
                report.nonce
            )
        );
        return _hashTypedDataV4(structHash);
    }

    function setPairConfig(bytes32 pairId, PairConfig calldata config)
        external
        onlyRole(PRICE_ADMIN_ROLE)
    {
        if (pairId == bytes32(0)) revert InvalidPair();
        if (
            config.minSources == 0 || config.minSources > MAX_SOURCES_PER_UPDATE
                || config.maxAge == 0 || config.maxFutureSkew > config.maxAge
                || config.maxDeviationBps > BPS
        ) revert InvalidPairConfig();

        pairConfig[pairId] = config;
        emit PairConfigChanged(
            pairId,
            config.enabled,
            config.minSources,
            config.maxAge,
            config.maxFutureSkew,
            config.maxDeviationBps
        );
    }

    /// @notice Submit one signed observation per distinct source; the accepted price is their median.
    /// @dev Sources must be sorted by sourceId. Each source has its own signer quorum in OracleRegistry.
    ///      A deviation breach consumes the signed reports and activates the breaker without changing
    ///      the last accepted price. Admin reset clears the baseline; the next valid update re-seeds it.
    function submitReports(
        bytes32 pairId,
        PriceReport[] calldata reports,
        address[][] calldata signers,
        bytes[][] calldata signatures
    ) external returns (bool accepted, uint256 resultingPriceWad) {
        PairConfig memory config = pairConfig[pairId];
        if (!config.enabled) revert PairDisabled(pairId);
        if (circuitBroken[pairId]) revert CircuitBreakerActive(pairId);
        if (reports.length > MAX_SOURCES_PER_UPDATE) revert TooManySources(reports.length);
        if (reports.length < config.minSources) {
            revert InsufficientSources(reports.length, config.minSources);
        }
        if (reports.length != signers.length || reports.length != signatures.length) {
            revert ReportArrayLengthMismatch();
        }

        uint256[] memory prices = new uint256[](reports.length);
        uint64 oldestObservedAt = type(uint64).max;
        bytes32 previousSourceId;

        for (uint256 i; i < reports.length; ++i) {
            PriceReport calldata report = reports[i];
            if (
                report.reportId == bytes32(0) || report.pairId != pairId
                    || report.sourceId == bytes32(0) || report.priceWad == 0
                    || report.observedAt == 0 || report.validUntil <= block.timestamp
                    || report.validUntil <= report.observedAt
                    || uint256(report.observedAt) > block.timestamp + config.maxFutureSkew
                    || block.timestamp > uint256(report.observedAt) + config.maxAge
                    || uint256(report.validUntil) > uint256(report.observedAt) + config.maxAge
            ) revert InvalidReport();

            if (report.sourceId <= previousSourceId) revert SourcesNotStrictlyAscending();
            previousSourceId = report.sourceId;

            if (consumedReportIds[report.reportId]) revert DuplicateReport(report.reportId);
            uint64 previousNonce = lastSourceNonce[pairId][report.sourceId];
            if (report.nonce <= previousNonce) {
                revert InvalidSourceNonce(report.sourceId, report.nonce, previousNonce);
            }

            if (signers[i].length != signatures[i].length) revert SignatureCountMismatch();
            bytes32 reportDigest = digest(report);
            for (uint256 j; j < signers[i].length; ++j) {
                bytes32 boundSource = signerSourceBinding[pairId][signers[i][j]];
                if (boundSource != bytes32(0) && boundSource != report.sourceId) {
                    revert SignerBoundToDifferentSource(signers[i][j], boundSource, report.sourceId);
                }
                for (uint256 priorSource; priorSource < i; ++priorSource) {
                    for (uint256 priorSigner; priorSigner < signers[priorSource].length; ++priorSigner) {
                        if (signers[i][j] == signers[priorSource][priorSigner]) {
                            revert DuplicateSignerAcrossSources(signers[i][j]);
                        }
                    }
                }
                address recovered = ECDSA.recover(reportDigest, signatures[i][j]);
                if (recovered != signers[i][j]) {
                    revert InvalidPriceSignature(signers[i][j], recovered);
                }
            }
            oracleRegistry.verifyQuorum(
                sourceClaimType(pairId, report.sourceId), signers[i]
            );
            for (uint256 j; j < signers[i].length; ++j) {
                signerSourceBinding[pairId][signers[i][j]] = report.sourceId;
            }

            consumedReportIds[report.reportId] = true;
            lastSourceNonce[pairId][report.sourceId] = report.nonce;
            latestSourceObservation[pairId][report.sourceId] = SourceObservation({
                priceWad: report.priceWad,
                observedAt: report.observedAt,
                validUntil: report.validUntil,
                nonce: report.nonce
            });
            prices[i] = report.priceWad;
            if (report.observedAt < oldestObservedAt) oldestObservedAt = report.observedAt;

            emit SourcePriceObserved(
                pairId,
                report.sourceId,
                report.reportId,
                report.priceWad,
                report.observedAt,
                report.nonce
            );
        }

        uint256 proposedPrice = _median(prices);
        uint256 previousPrice = lastPriceWad[pairId];
        if (previousPrice != 0) {
            uint256 deviation = Math.mulDiv(
                proposedPrice > previousPrice
                    ? proposedPrice - previousPrice
                    : previousPrice - proposedPrice,
                BPS,
                previousPrice
            );
            if (deviation > config.maxDeviationBps) {
                circuitBroken[pairId] = true;
                emit PriceCircuitBreakerTriggered(
                    pairId, previousPrice, proposedPrice, deviation
                );
                return (false, previousPrice);
            }
        }

        lastPriceWad[pairId] = proposedPrice;
        lastObservedAt[pairId] = oldestObservedAt;
        emit PriceAccepted(pairId, proposedPrice, oldestObservedAt, uint8(reports.length));
        return (true, proposedPrice);
    }

    function getPrice(bytes32 pairId) external view returns (uint256 priceWad, uint64 observedAt) {
        if (circuitBroken[pairId]) revert CircuitBreakerActive(pairId);
        PairConfig memory config = pairConfig[pairId];
        if (!config.enabled || lastPriceWad[pairId] == 0) revert PriceNotAvailable(pairId);
        observedAt = lastObservedAt[pairId];
        if (block.timestamp > uint256(observedAt) + config.maxAge) {
            revert PriceStale(pairId, observedAt);
        }
        return (lastPriceWad[pairId], observedAt);
    }

    function resetCircuitBreaker(bytes32 pairId) external onlyRole(PRICE_ADMIN_ROLE) {
        if (!circuitBroken[pairId]) revert PriceNotAvailable(pairId);
        circuitBroken[pairId] = false;
        lastPriceWad[pairId] = 0;
        lastObservedAt[pairId] = 0;
        emit CircuitBreakerReset(pairId, msg.sender);
    }

    function _median(uint256[] memory values) internal pure returns (uint256) {
        for (uint256 i = 1; i < values.length; ++i) {
            uint256 value = values[i];
            uint256 j = i;
            while (j > 0 && values[j - 1] > value) {
                values[j] = values[j - 1];
                --j;
            }
            values[j] = value;
        }

        uint256 middle = values.length / 2;
        if (values.length % 2 == 1) return values[middle];
        return Math.average(values[middle - 1], values[middle]);
    }
}
