// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script} from "forge-std/Script.sol";
import {TomanToken} from "../src/TomanToken.sol";
import {TomanEmergencyCouncil} from "../src/TomanEmergencyCouncil.sol";
import {ReserveRegistry} from "../src/ReserveRegistry.sol";
import {ReserveAttestationController} from "../src/ReserveAttestationController.sol";
import {IssuanceController} from "../src/IssuanceController.sol";
import {RedemptionController} from "../src/RedemptionController.sol";
import {IdentityRegistry} from "../src/IdentityRegistry.sol";
import {HolderAssembly} from "../src/HolderAssembly.sol";
import {CoalitionManager} from "../src/CoalitionManager.sol";
import {TomanTimelock} from "../src/TomanTimelock.sol";
import {DualChamberGovernor} from "../src/DualChamberGovernor.sol";
import {TomanMarketRegistry} from "../src/markets/TomanMarketRegistry.sol";
import {TomanGovernedLiquidityVault} from "../src/markets/TomanGovernedLiquidityVault.sol";
import {OracleRegistry} from "../src/oracle/OracleRegistry.sol";
import {TomanPriceOracle} from "../src/oracle/TomanPriceOracle.sol";
import {TradeFactory} from "../src/commerce/TradeFactory.sol";
import {TomanMarginEngine} from "../src/markets/TomanMarginEngine.sol";

/// @notice Full-system deployment bootstrap. Admin control ends at the governance timelock.
contract DeployToman is Script {
    event TomanSystemDeployed(
        address token,
        address emergencyCouncil,
        address reserveRegistry,
        address reserveAttestationController,
        address issuanceController,
        address redemptionController,
        address identityRegistry,
        address holderAssembly,
        address coalitionManager,
        address governor,
        address timelock,
        address oracleRegistry,
        address priceOracle,
        address marketRegistry,
        address governedLiquidityVault,
        address tradeFactory,
        address marginEngine
    );

    function run() external {
        uint256 privateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(privateKey);
        uint256 expectedChainId = vm.envUint("EXPECTED_CHAIN_ID");
        require(block.chainid == expectedChainId, "UNEXPECTED_CHAIN_ID");

        address reserveAttestor = vm.envAddress("RESERVE_ATTESTOR");
        address reserveAttestor2 = vm.envAddress("RESERVE_ATTESTOR_2");
        address reserveAttestor3 = vm.envAddress("RESERVE_ATTESTOR_3");
        address reserveAttestor4 = vm.envAddress("RESERVE_ATTESTOR_4");
        address reserveAttestor5 = vm.envAddress("RESERVE_ATTESTOR_5");
        address issuer = vm.envAddress("ISSUER_OPERATOR");
        // REDEMPTION_OPERATOR is retained as the first settlement signer for compatibility.
        address redemptionSigner1 = vm.envAddress("REDEMPTION_OPERATOR");
        address redemptionSigner2 = vm.envAddress("REDEMPTION_SIGNER_2");
        address redemptionSigner3 = vm.envAddress("REDEMPTION_SIGNER_3");
        address redemptionSigner4 = vm.envAddress("REDEMPTION_SIGNER_4");
        address redemptionSigner5 = vm.envAddress("REDEMPTION_SIGNER_5");
        address identityAttestor = vm.envAddress("IDENTITY_ATTESTOR");
        address emergencySigner1 = vm.envAddress("EMERGENCY_SIGNER_1");
        address emergencySigner2 = vm.envAddress("EMERGENCY_SIGNER_2");
        address emergencySigner3 = vm.envAddress("EMERGENCY_SIGNER_3");
        address emergencySigner4 = vm.envAddress("EMERGENCY_SIGNER_4");
        address emergencySigner5 = vm.envAddress("EMERGENCY_SIGNER_5");

        // Official DotOne V3 candidate deployments. Constructors verify code and factory linkage on chain 505.
        address dotOneV3Factory = vm.envAddress("DOTONE_V3_FACTORY");
        address dotOneV3PositionManager = vm.envAddress("DOTONE_V3_POSITION_MANAGER");
        address dotOneV3SwapRouter = vm.envAddress("DOTONE_V3_SWAP_ROUTER");
        require(dotOneV3Factory.code.length != 0, "DOTONE_V3_FACTORY_HAS_NO_CODE");
        require(dotOneV3PositionManager.code.length != 0, "DOTONE_V3_POSITION_MANAGER_HAS_NO_CODE");
        require(dotOneV3SwapRouter.code.length != 0, "DOTONE_V3_SWAP_ROUTER_HAS_NO_CODE");

        address[] memory controlledAddresses = new address[](17);
        controlledAddresses[0] = reserveAttestor;
        controlledAddresses[1] = reserveAttestor2;
        controlledAddresses[2] = reserveAttestor3;
        controlledAddresses[3] = reserveAttestor4;
        controlledAddresses[4] = reserveAttestor5;
        controlledAddresses[5] = issuer;
        controlledAddresses[6] = redemptionSigner1;
        controlledAddresses[7] = redemptionSigner2;
        controlledAddresses[8] = redemptionSigner3;
        controlledAddresses[9] = redemptionSigner4;
        controlledAddresses[10] = redemptionSigner5;
        controlledAddresses[11] = identityAttestor;
        controlledAddresses[12] = emergencySigner1;
        controlledAddresses[13] = emergencySigner2;
        controlledAddresses[14] = emergencySigner3;
        controlledAddresses[15] = emergencySigner4;
        controlledAddresses[16] = emergencySigner5;

        for (uint256 i; i < controlledAddresses.length; ++i) {
            require(controlledAddresses[i] != address(0), "ROLE_ADDRESS_ZERO");
            require(controlledAddresses[i] != deployer, "ROLE_MUST_DIFFER_FROM_DEPLOYER");
            for (uint256 j = i + 1; j < controlledAddresses.length; ++j) {
                require(controlledAddresses[i] != controlledAddresses[j], "ROLE_ADDRESSES_MUST_BE_UNIQUE");
            }
        }

        address[3] memory v3Contracts = [
            dotOneV3Factory,
            dotOneV3PositionManager,
            dotOneV3SwapRouter
        ];
        for (uint256 i; i < v3Contracts.length; ++i) {
            require(v3Contracts[i] != deployer, "V3_CONTRACT_MUST_DIFFER_FROM_DEPLOYER");
            for (uint256 j; j < controlledAddresses.length; ++j) {
                require(v3Contracts[i] != controlledAddresses[j], "V3_CONTRACT_MUST_DIFFER_FROM_ROLE");
            }
            for (uint256 j = i + 1; j < v3Contracts.length; ++j) {
                require(v3Contracts[i] != v3Contracts[j], "V3_CONTRACT_ADDRESSES_MUST_BE_UNIQUE");
            }
        }

        address[] memory settlementSigners = new address[](5);
        settlementSigners[0] = redemptionSigner1;
        settlementSigners[1] = redemptionSigner2;
        settlementSigners[2] = redemptionSigner3;
        settlementSigners[3] = redemptionSigner4;
        settlementSigners[4] = redemptionSigner5;

        address[15] memory thresholdSigners = [
            reserveAttestor,
            reserveAttestor2,
            reserveAttestor3,
            reserveAttestor4,
            reserveAttestor5,
            redemptionSigner1,
            redemptionSigner2,
            redemptionSigner3,
            redemptionSigner4,
            redemptionSigner5,
            emergencySigner1,
            emergencySigner2,
            emergencySigner3,
            emergencySigner4,
            emergencySigner5
        ];
        for (uint256 i; i < thresholdSigners.length; ++i) {
            require(thresholdSigners[i].code.length == 0, "THRESHOLD_SIGNER_MUST_BE_EOA");
        }

        address[5] memory emergencySigners = [
            emergencySigner1,
            emergencySigner2,
            emergencySigner3,
            emergencySigner4,
            emergencySigner5
        ];

        vm.startBroadcast(privateKey);

        // The deployer temporarily holds pause roles only during bootstrap; they are revoked below.
        TomanToken token = new TomanToken(deployer, deployer, deployer);
        TomanEmergencyCouncil emergencyCouncil =
            new TomanEmergencyCouncil(deployer, address(token), emergencySigners);
        ReserveRegistry reserves = new ReserveRegistry(deployer, address(token), deployer);
        address[] memory reserveSigners = new address[](5);
        reserveSigners[0] = reserveAttestor;
        reserveSigners[1] = reserveAttestor2;
        reserveSigners[2] = reserveAttestor3;
        reserveSigners[3] = reserveAttestor4;
        reserveSigners[4] = reserveAttestor5;
        ReserveAttestationController reserveAttestationController =
            new ReserveAttestationController(deployer, address(reserves), reserveSigners, 3);
        reserves.grantRole(reserves.ATTESTOR_ROLE(), address(reserveAttestationController));
        reserves.renounceRole(reserves.ATTESTOR_ROLE(), deployer);
        IssuanceController issuance =
            new IssuanceController(deployer, address(token), address(reserves), issuer);
        RedemptionController redemption =
            new RedemptionController(deployer, address(token), address(reserves), settlementSigners, 3);

        token.setIssuanceController(address(issuance));
        reserves.grantRole(reserves.REDEMPTION_CONTROLLER_ROLE(), address(redemption));
        token.grantRole(token.FROZEN_REFUND_ROLE(), address(redemption));

        TomanTimelock timelock = new TomanTimelock(deployer);
        TradeFactory tradeFactory = new TradeFactory(address(timelock), address(token));
        OracleRegistry oracleRegistry = new OracleRegistry(deployer, deployer);
        TomanPriceOracle priceOracle = new TomanPriceOracle(deployer, deployer, oracleRegistry);
        TomanMarginEngine marginEngine = new TomanMarginEngine(
            address(timelock), address(emergencyCouncil), address(token), address(priceOracle)
        );
        emergencyCouncil.setMarginEngine(address(marginEngine));

        // These contracts are bound to the existing dual-chamber timelock from construction.
        // Market tokens (USDT/DAI/W-DOTO) remain unconfigured until their official DotOne token
        // addresses and runtime code hashes have been independently verified and approved.
        TomanMarketRegistry marketRegistry = new TomanMarketRegistry(
            address(timelock),
            address(token),
            dotOneV3Factory,
            dotOneV3PositionManager,
            dotOneV3SwapRouter,
            address(priceOracle)
        );
        TomanGovernedLiquidityVault governedLiquidityVault = new TomanGovernedLiquidityVault(
            address(timelock),
            address(marketRegistry),
            dotOneV3PositionManager
        );

        IdentityRegistry identities = new IdentityRegistry(deployer, identityAttestor);
        HolderAssembly holderAssembly = new HolderAssembly(address(identities));
        identities.setHolderAssembly(address(holderAssembly));
        identities.grantRole(identities.DEFAULT_ADMIN_ROLE(), address(timelock));
        identities.renounceRole(identities.DEFAULT_ADMIN_ROLE(), deployer);
        CoalitionManager coalitions = new CoalitionManager(address(identities));
        DualChamberGovernor governor = new DualChamberGovernor(
            address(token),
            address(identities),
            address(holderAssembly),
            address(timelock)
        );

        timelock.grantRole(timelock.PROPOSER_ROLE(), address(governor));
        timelock.grantRole(timelock.CANCELLER_ROLE(), address(governor));

        // Emergency actions require 3-of-5 signatures. Timelock is the delayed governance recovery path.
        token.grantRole(token.PAUSER_ROLE(), address(emergencyCouncil));
        token.grantRole(token.UNPAUSER_ROLE(), address(emergencyCouncil));
        token.grantRole(token.ACCOUNT_FREEZER_ROLE(), address(emergencyCouncil));
        token.grantRole(token.PAUSER_ROLE(), address(timelock));
        token.grantRole(token.UNPAUSER_ROLE(), address(timelock));
        token.revokeRole(token.PAUSER_ROLE(), deployer);
        token.revokeRole(token.UNPAUSER_ROLE(), deployer);

        // Transfer contract administration to the timelock, then remove the deployer.
        token.grantRole(token.DEFAULT_ADMIN_ROLE(), address(timelock));
        token.renounceRole(token.DEFAULT_ADMIN_ROLE(), deployer);

        emergencyCouncil.grantRole(emergencyCouncil.DEFAULT_ADMIN_ROLE(), address(timelock));
        emergencyCouncil.renounceRole(emergencyCouncil.DEFAULT_ADMIN_ROLE(), deployer);

        reserves.grantRole(reserves.DEFAULT_ADMIN_ROLE(), address(timelock));
        reserves.renounceRole(reserves.DEFAULT_ADMIN_ROLE(), deployer);

        reserveAttestationController.grantRole(
            reserveAttestationController.DEFAULT_ADMIN_ROLE(), address(timelock)
        );
        reserveAttestationController.renounceRole(
            reserveAttestationController.DEFAULT_ADMIN_ROLE(), deployer
        );

        issuance.grantRole(issuance.DEFAULT_ADMIN_ROLE(), address(timelock));
        issuance.renounceRole(issuance.DEFAULT_ADMIN_ROLE(), deployer);

        redemption.grantRole(redemption.DEFAULT_ADMIN_ROLE(), address(timelock));
        redemption.renounceRole(redemption.DEFAULT_ADMIN_ROLE(), deployer);

        oracleRegistry.grantRole(oracleRegistry.DEFAULT_ADMIN_ROLE(), address(timelock));
        oracleRegistry.grantRole(oracleRegistry.ORACLE_ADMIN_ROLE(), address(timelock));
        oracleRegistry.renounceRole(oracleRegistry.DEFAULT_ADMIN_ROLE(), deployer);
        oracleRegistry.renounceRole(oracleRegistry.ORACLE_ADMIN_ROLE(), deployer);

        priceOracle.grantRole(priceOracle.DEFAULT_ADMIN_ROLE(), address(timelock));
        priceOracle.grantRole(priceOracle.PRICE_ADMIN_ROLE(), address(timelock));
        priceOracle.renounceRole(priceOracle.DEFAULT_ADMIN_ROLE(), deployer);
        priceOracle.renounceRole(priceOracle.PRICE_ADMIN_ROLE(), deployer);

        timelock.renounceRole(timelock.DEFAULT_ADMIN_ROLE(), deployer);

        vm.stopBroadcast();

        emit TomanSystemDeployed(
            address(token),
            address(emergencyCouncil),
            address(reserves),
            address(reserveAttestationController),
            address(issuance),
            address(redemption),
            address(identities),
            address(holderAssembly),
            address(coalitions),
            address(governor),
            address(timelock),
            address(oracleRegistry),
            address(priceOracle),
            address(marketRegistry),
            address(governedLiquidityVault),
            address(tradeFactory),
            address(marginEngine)
        );
    }
}
