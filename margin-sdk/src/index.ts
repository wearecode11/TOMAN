import {
  getAddress,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  type Account
} from "viem";

const marginAbi = parseAbi([
  "function toman() view returns (address)",
  "function priceOracle() view returns (address)",
  "function insuranceBalance() view returns (uint256)",
  "function reservedInsurance() view returns (uint256)",
  "function emergencySettlementPrices(bytes32 marketId) view returns (uint256 priceWad,uint64 validUntil)",
  "function totalPositionCollateral() view returns (uint256)",
  "function nextPositionId() view returns (uint256)",
  "function getMarket(bytes32 marketId) view returns (((bytes32 pricePairId,uint16 maxLeverageBps,uint16 maintenanceMarginBps,uint16 tradingFeeBps,uint16 fundingRateBpsPerHour,uint16 liquidatorRewardBps,uint16 maxProfitBps,uint16 maxOracleDeviationBps,uint256 maxOpenInterestWad,bool enabled) config,uint256 openInterestWad,uint256 fundingIndexWad,uint256 lastMarkPriceWad,uint64 fundingUpdatedAt,bool circuitBroken) market)",
  "function positions(uint256 positionId) view returns (address owner,bytes32 marketId,bool isLong,bool active,uint64 openedAt,uint256 collateralWad,uint256 notionalWad,uint256 baseSizeWad,uint256 entryPriceWad,uint256 fundingIndexAtOpenWad,uint256 reservedProfitWad)",
  "function getPositionHealth(uint256 positionId) view returns (uint256 equityWad,uint256 maintenanceMarginWad,bool liquidatable,uint256 markPriceWad)",
  "function getCurrentFundingIndex(bytes32 marketId) view returns (uint256)",
  "function getPositionFunding(uint256 positionId) view returns (uint256 currentFundingIndexWad,uint256 grossFundingDueWad,uint256 fundingPayableWad,uint256 remainingCollateralWad)",
  "function openPosition(bytes32 marketId,bool isLong,uint256 notionalWad,uint256 collateralWad,uint256 limitPriceWad) returns (uint256 positionId)",
  "function closePosition(uint256 positionId,uint256 minPayoutWad) returns (uint256 payoutWad)",
  "function liquidatePosition(uint256 positionId) returns (uint256 ownerPayoutWad)",
  "function fundInsurance(uint256 amount)",
  "function refreshMarketPrice(bytes32 marketId) returns (bool accepted)",
  "event PositionOpened(uint256 indexed positionId,bytes32 indexed marketId,address indexed trader,bool isLong,uint256 notionalWad,uint256 collateralWad,uint256 entryPriceWad,uint256 reservedProfitWad)",
  "event PositionClosed(uint256 indexed positionId,address indexed trader,uint256 exitPriceWad,int256 realizedPnlWad,uint256 fundingPaidWad,uint256 feePaidWad,uint256 payoutWad)",
  "event PositionLiquidated(uint256 indexed positionId,address indexed trader,address indexed liquidator,uint256 markPriceWad,uint256 liquidatorRewardWad,uint256 ownerPayoutWad)",
  "event InsuranceFunded(address indexed provider,uint256 amount,uint256 newBalance)",
  "event MarketPriceRefreshed(bytes32 indexed marketId,uint256 priceWad,uint64 observedAt)"
]);

export interface TomanMarginSdkConfig {
  publicClient: PublicClient;
  walletClient: WalletClient;
  chainId: number;
  engine: Address;
}

export interface MarginMarketConfig {
  pricePairId: Hex;
  maxLeverageBps: number;
  maintenanceMarginBps: number;
  tradingFeeBps: number;
  fundingRateBpsPerHour: number;
  liquidatorRewardBps: number;
  maxProfitBps: number;
  maxOracleDeviationBps: number;
  maxOpenInterestWad: bigint;
  enabled: boolean;
}

export interface MarginMarketSnapshot {
  config: MarginMarketConfig;
  openInterestWad: bigint;
  fundingIndexWad: bigint;
  lastMarkPriceWad: bigint;
  fundingUpdatedAt: bigint;
  circuitBroken: boolean;
}

export interface MarginPositionSnapshot {
  owner: Address;
  marketId: Hex;
  isLong: boolean;
  active: boolean;
  openedAt: bigint;
  collateralWad: bigint;
  notionalWad: bigint;
  baseSizeWad: bigint;
  entryPriceWad: bigint;
  fundingIndexAtOpenWad: bigint;
  reservedProfitWad: bigint;
}

export interface MarginPositionHealth {
  equityWad: bigint;
  maintenanceMarginWad: bigint;
  liquidatable: boolean;
  markPriceWad: bigint;
}
export interface MarginPositionFunding {
  currentFundingIndexWad: bigint;
  grossFundingDueWad: bigint;
  fundingPayableWad: bigint;
  remainingCollateralWad: bigint;
}

export interface MarginInsuranceSnapshot {
  balanceWad: bigint;
  reservedWad: bigint;
  freeWad: bigint;
  positionCollateralWad: bigint;
}

function checkedAddress(value: string, label: string): Address {
  if (!isAddress(value)) throw new Error(label + " is not a valid EVM address");
  return getAddress(value);
}

function validateBytes32(value: Hex, label: string): void {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error(label + " must be a bytes32 value");
}

export class TomanMarginSdk {
  readonly config: TomanMarginSdkConfig;
  readonly engine: Address;

  constructor(config: TomanMarginSdkConfig) {
    if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) {
      throw new Error("Invalid chain ID");
    }
    this.config = config;
    this.engine = checkedAddress(config.engine, "Margin engine");
  }

  private account(): Account {
    const account = this.config.walletClient.account;
    if (!account) throw new Error("WalletClient must be configured with a connected account");
    return account;
  }

  private async assertChain(): Promise<void> {
    const walletChain = this.config.walletClient.chain;
    const publicChain = this.config.publicClient.chain;
    if (walletChain && walletChain.id !== this.config.chainId) {
      throw new Error("WalletClient is connected to the wrong chain");
    }
    if (publicChain && publicChain.id !== this.config.chainId) {
      throw new Error("PublicClient is connected to the wrong chain");
    }
  }

  private async write(functionName: string, args: readonly unknown[]): Promise<Hex> {
    await this.assertChain();
    const account = this.account();
    return this.config.walletClient.writeContract({
      account,
      address: this.engine,
      abi: marginAbi,
      functionName,
      args
    } as never);
  }

  async readEngineAddresses(): Promise<{ toman: Address; priceOracle: Address }> {
    await this.assertChain();
    const [toman, priceOracle] = await Promise.all([
      this.config.publicClient.readContract({
        address: this.engine, abi: marginAbi, functionName: "toman"
      }),
      this.config.publicClient.readContract({
        address: this.engine, abi: marginAbi, functionName: "priceOracle"
      })
    ]);
    return { toman: getAddress(toman), priceOracle: getAddress(priceOracle) };
  }

  async readEmergencySettlementPrice(marketId: Hex): Promise<{ priceWad: bigint; validUntil: bigint }> {
    await this.assertChain();
    validateBytes32(marketId, "Market ID");
    const result = await this.config.publicClient.readContract({
      address: this.engine,
      abi: marginAbi,
      functionName: "emergencySettlementPrices",
      args: [marketId]
    });
    return { priceWad: result[0], validUntil: result[1] };
  }

  async readInsurance(): Promise<MarginInsuranceSnapshot> {
    await this.assertChain();
    const [balanceWad, reservedWad, positionCollateralWad] = await Promise.all([
      this.config.publicClient.readContract({
        address: this.engine, abi: marginAbi, functionName: "insuranceBalance"
      }),
      this.config.publicClient.readContract({
        address: this.engine, abi: marginAbi, functionName: "reservedInsurance"
      }),
      this.config.publicClient.readContract({
        address: this.engine, abi: marginAbi, functionName: "totalPositionCollateral"
      })
    ]);
    return {
      balanceWad,
      reservedWad,
      freeWad: balanceWad > reservedWad ? balanceWad - reservedWad : 0n,
      positionCollateralWad
    };
  }

  async readMarket(marketId: Hex): Promise<MarginMarketSnapshot> {
    await this.assertChain();
    validateBytes32(marketId, "Market ID");
    const decoded = await this.config.publicClient.readContract({
      address: this.engine, abi: marginAbi, functionName: "getMarket", args: [marketId]
    }) as unknown;
    const candidate = Array.isArray(decoded)
      ? decoded[0]
      : decoded && typeof decoded === "object" && "market" in decoded
        ? (decoded as { market: unknown }).market
        : decoded;
    if (!candidate || typeof candidate !== "object" || !("config" in candidate)) {
      throw new Error("Unexpected getMarket return shape from the deployed engine");
    }
    const result = candidate as {
      config: MarginMarketConfig;
      openInterestWad: bigint;
      fundingIndexWad: bigint;
      lastMarkPriceWad: bigint;
      fundingUpdatedAt: bigint;
      circuitBroken: boolean;
    };
    return {
      config: result.config,
      openInterestWad: result.openInterestWad,
      fundingIndexWad: result.fundingIndexWad,
      lastMarkPriceWad: result.lastMarkPriceWad,
      fundingUpdatedAt: result.fundingUpdatedAt,
      circuitBroken: result.circuitBroken
    };
  }

  async readPosition(positionId: bigint): Promise<MarginPositionSnapshot> {
    await this.assertChain();
    if (positionId <= 0n) throw new Error("Position ID must be positive");
    const result = await this.config.publicClient.readContract({
      address: this.engine, abi: marginAbi, functionName: "positions", args: [positionId]
    }) as unknown as readonly [Address,Hex,boolean,boolean,bigint,bigint,bigint,bigint,bigint,bigint,bigint];
    return {
      owner: getAddress(result[0]),
      marketId: result[1],
      isLong: result[2],
      active: result[3],
      openedAt: result[4],
      collateralWad: result[5],
      notionalWad: result[6],
      baseSizeWad: result[7],
      entryPriceWad: result[8],
      fundingIndexAtOpenWad: result[9],
      reservedProfitWad: result[10]
    };
  }

  async readPositionHealth(positionId: bigint): Promise<MarginPositionHealth> {
    await this.assertChain();
    if (positionId <= 0n) throw new Error("Position ID must be positive");
    const result = await this.config.publicClient.readContract({
      address: this.engine, abi: marginAbi, functionName: "getPositionHealth", args: [positionId]
    });
    return {
      equityWad: result[0],
      maintenanceMarginWad: result[1],
      liquidatable: result[2],
      markPriceWad: result[3]
    };
  }

  async readCurrentFundingIndex(marketId: Hex): Promise<bigint> {
    await this.assertChain();
    validateBytes32(marketId, "Market ID");
    return this.config.publicClient.readContract({
      address: this.engine,
      abi: marginAbi,
      functionName: "getCurrentFundingIndex",
      args: [marketId]
    });
  }

  async readPositionFunding(positionId: bigint): Promise<MarginPositionFunding> {
    await this.assertChain();
    if (positionId <= 0n) throw new Error("Position ID must be positive");
    let result;
    try {
      result = await this.config.publicClient.readContract({
        address: this.engine,
        abi: marginAbi,
        functionName: "getPositionFunding",
        args: [positionId]
      });
    } catch (error) {
      throw new Error(
        "Funding preview is unavailable from this deployed engine. Deploy a TomanMarginEngine build that includes getPositionFunding. " +
        String(error)
      );
    }
    return {
      currentFundingIndexWad: result[0],
      grossFundingDueWad: result[1],
      fundingPayableWad: result[2],
      remainingCollateralWad: result[3]
    };
  }

  async nextPositionId(): Promise<bigint> {
    await this.assertChain();
    return this.config.publicClient.readContract({
      address: this.engine, abi: marginAbi, functionName: "nextPositionId"
    });
  }

  async openPosition(input: {
    marketId: Hex;
    isLong: boolean;
    notionalWad: bigint;
    collateralWad: bigint;
    limitPriceWad: bigint;
  }): Promise<Hex> {
    validateBytes32(input.marketId, "Market ID");
    if (input.notionalWad <= 0n || input.collateralWad <= 0n || input.limitPriceWad <= 0n) {
      throw new Error("Notional, collateral and limit price must be positive");
    }
    return this.write("openPosition", [
      input.marketId, input.isLong, input.notionalWad, input.collateralWad, input.limitPriceWad
    ]);
  }

  async closePosition(positionId: bigint, minPayoutWad = 0n): Promise<Hex> {
    if (positionId <= 0n || minPayoutWad < 0n) throw new Error("Invalid close parameters");
    return this.write("closePosition", [positionId, minPayoutWad]);
  }

  async liquidatePosition(positionId: bigint): Promise<Hex> {
    if (positionId <= 0n) throw new Error("Position ID must be positive");
    return this.write("liquidatePosition", [positionId]);
  }

  async fundInsurance(amountWad: bigint): Promise<Hex> {
    if (amountWad <= 0n) throw new Error("Insurance funding amount must be positive");
    return this.write("fundInsurance", [amountWad]);
  }

  async refreshMarketPrice(marketId: Hex): Promise<Hex> {
    validateBytes32(marketId, "Market ID");
    return this.write("refreshMarketPrice", [marketId]);
  }

  async getTraderPositionIds(trader?: Address, fromBlock?: bigint): Promise<bigint[]> {
    await this.assertChain();
    const owner = trader ? checkedAddress(trader, "Trader") : checkedAddress(this.account().address, "Trader");
    const logs = await this.config.publicClient.getContractEvents({
      address: this.engine,
      abi: marginAbi,
      eventName: "PositionOpened",
      args: { trader: owner },
      fromBlock: fromBlock ?? 0n
    });
    const ids = logs.map((log) => log.args.positionId).filter((value): value is bigint => value !== undefined);
    return [...new Set(ids)];
  }

  async waitForTransaction(hash: Hex) {
    await this.assertChain();
    return this.config.publicClient.waitForTransactionReceipt({ hash });
  }
}
