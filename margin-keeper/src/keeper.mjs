import {
  createPublicClient,
  createWalletClient,
  defineChain,
  decodeEventLog,
  encodeFunctionData,
  fallback,
  formatUnits,
  http,
  keccak256,
  isAddress,
  parseAbi,
  getAddress
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const ABI = parseAbi([
  "function nextPositionId() view returns (uint256)",
  "function positions(uint256 positionId) view returns (address owner,bytes32 marketId,bool isLong,bool active,uint64 openedAt,uint256 collateralWad,uint256 notionalWad,uint256 baseSizeWad,uint256 entryPriceWad,uint256 fundingIndexAtOpenWad,uint256 reservedProfitWad)",
  "function getPositionHealth(uint256 positionId) view returns (uint256 equityWad,uint256 maintenanceMarginWad,bool liquidatable,uint256 markPriceWad)",
  "function liquidatePosition(uint256 positionId) returns (uint256 ownerPayoutWad)",
  "function refreshMarketPrice(bytes32 marketId) returns (bool accepted)",
  "function getMarket(bytes32 marketId) view returns (((bytes32 pricePairId,uint16 maxLeverageBps,uint16 maintenanceMarginBps,uint16 tradingFeeBps,uint16 fundingRateBpsPerHour,uint16 liquidatorRewardBps,uint16 maxProfitBps,uint16 maxOracleDeviationBps,uint256 maxOpenInterestWad,bool enabled) config,uint256 openInterestWad,uint256 fundingIndexWad,uint256 lastMarkPriceWad,uint64 fundingUpdatedAt,bool circuitBroken) market)",
  "event PositionLiquidated(uint256 indexed positionId,address indexed trader,address indexed liquidator,uint256 markPriceWad,uint256 liquidatorRewardWad,uint256 ownerPayoutWad)",
  "event MarketPriceRefreshed(bytes32 indexed marketId,uint256 priceWad,uint64 observedAt)",
  "event MarketCircuitBreakerTriggered(bytes32 indexed marketId,uint256 previousPriceWad,uint256 proposedPriceWad,uint256 deviationBps)"
]);

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing required environment variable " + name);
  return value;
}
function boolEnv(name, fallback=false) {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (["true","1","yes"].includes(value)) return true;
  if (["false","0","no"].includes(value)) return false;
  throw new Error(name + " must be true or false");
}
function positiveInt(value, name, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (!/^\d+$/.test(value)) throw new Error(name + " must be a positive integer");
  const parsed=Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(name + " must be a positive safe integer");
  return parsed;
}
function log(level,message,fields={}) {
  process.stdout.write(JSON.stringify({
    time:new Date().toISOString(),level,message,...fields
  })+"\n");
}
function toman(value) {
  return formatUnits(value,18);
}
function marketRefreshOutcome(receipt,marketId) {
  let refreshed=false;
  let circuitBreaker;
  for(const entry of receipt.logs) {
    if(getAddress(entry.address)!==engine) continue;
    try {
      const decoded=decodeEventLog({
        abi:ABI,
        data:entry.data,
        topics:entry.topics,
        strict:true
      });
      if(decoded.eventName==="MarketPriceRefreshed"&&
        decoded.args.marketId.toLowerCase()===marketId.toLowerCase()) {
        refreshed=true;
      } else if(decoded.eventName==="MarketCircuitBreakerTriggered"&&
        decoded.args.marketId.toLowerCase()===marketId.toLowerCase()) {
        circuitBreaker=decoded.args;
      }
    } catch {
      // Ignore unrelated logs emitted by the other contracts in the transaction.
    }
  }
  return {refreshed,circuitBreaker};
}

function liquidationOutcome(receipt,positionId,expectedTrader) {
  const matches=[];
  for(const entry of receipt.logs) {
    if(entry.address.toLowerCase()!==engine.toLowerCase()) continue;
    try {
      const decoded=decodeEventLog({
        abi:ABI,
        data:entry.data,
        topics:entry.topics,
        strict:true
      });
      if(decoded.eventName!=="PositionLiquidated") continue;
      if(decoded.args.positionId!==positionId) continue;
      if(getAddress(decoded.args.trader)!==getAddress(expectedTrader)) continue;
      if(getAddress(decoded.args.liquidator)==="0x0000000000000000000000000000000000000000") continue;
      matches.push(decoded.args);
    } catch {
      // Ignore unrelated or malformed logs; only the exact engine event can confirm liquidation.
    }
  }
  return {confirmed:matches.length===1,eventCount:matches.length,event:matches[0]};
}
async function sendAlert(webhook,payload) {
  if (!webhook) return;
  const response=await fetch(webhook,{
    method:"POST",
    headers:{"content-type":"application/json"},
    body:JSON.stringify(payload),
    signal:AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error("Alert webhook returned HTTP "+response.status);
}

async function transactionReceiptStillCanonicalAndFinal(receipt) {
  if(!receipt?.blockHash||receipt.blockNumber===null) {
    return {ok:false,reason:"transaction receipt is missing block identity"};
  }
  const [block,head]=await Promise.all([
    publicClient.getBlock({blockNumber:receipt.blockNumber}),
    publicClient.getBlockNumber()
  ]);
  if(block.hash?.toLowerCase()!==receipt.blockHash.toLowerCase()) {
    return {ok:false,reason:"transaction receipt block is no longer canonical"};
  }
  const confirmations=head>=receipt.blockNumber?head-receipt.blockNumber+1n:0n;
  if(confirmations<BigInt(minTransactionConfirmations)) {
    return {
      ok:false,
      reason:"transaction receipt has not reached MIN_TRANSACTION_CONFIRMATIONS",
      confirmations:confirmations.toString()
    };
  }
  const canonicalRecheck=await publicClient.getBlock({blockNumber:receipt.blockNumber});
  if(canonicalRecheck.hash?.toLowerCase()!==receipt.blockHash.toLowerCase()) {
    return {ok:false,reason:"transaction receipt block changed during confirmation verification"};
  }
  return {ok:true,confirmations:confirmations.toString(),blockNumber:receipt.blockNumber.toString()};
}

const rpcUrl=required("DOTONE_RPC_URL");
const chainId=positiveInt(process.env.DOTONE_CHAIN_ID,"DOTONE_CHAIN_ID",505);
const engineAddressRaw=required("TOMAN_MARGIN_ENGINE_ADDRESS");
if (!isAddress(engineAddressRaw)) throw new Error("TOMAN_MARGIN_ENGINE_ADDRESS is invalid");
const engine=getAddress(engineAddressRaw);
const fallbackRpcUrls=(process.env.DOTONE_FALLBACK_RPC_URLS||"")
  .split(",").map(value=>value.trim()).filter(Boolean);
const candidateRpcUrls=[...new Set([rpcUrl,...fallbackRpcUrls])];
function validateRpcUrl(value) {
  let parsed;
  try { parsed=new URL(value); } catch { throw new Error("Invalid EVM RPC URL"); }
  const localHosts=new Set(["localhost","127.0.0.1","::1"]);
  if(parsed.protocol!=="https:" && !(parsed.protocol==="http:"&&localHosts.has(parsed.hostname))) {
    throw new Error("EVM RPC URLs must use HTTPS except for localhost development");
  }
  if(parsed.username||parsed.password) throw new Error("EVM RPC URLs must not embed credentials");
}
for(const candidate of candidateRpcUrls) validateRpcUrl(candidate);
const chain=defineChain({
  id:chainId,
  name:"TOMAN configured EVM chain",
  nativeCurrency:{name:"Native gas token",symbol:"GAS",decimals:18},
  rpcUrls:{default:{http:candidateRpcUrls}}
});
async function probeRpc(candidate) {
  const client=createPublicClient({chain,transport:http(candidate,{timeout:10000,retryCount:0})});
  const actualChainId=await client.getChainId();
  if(actualChainId!==chainId) throw new Error("RPC chain ID "+actualChainId+" does not match "+chainId);
  const code=await client.getBytecode({address:engine});
  if(!code||code==="0x") throw new Error("Margin engine bytecode is unavailable from this RPC");
  return {client,codeHash:keccak256(code)};
}
const primaryProbe=await probeRpc(rpcUrl).catch(error=>{
  throw new Error("Primary DOTONE_RPC_URL preflight failed: "+String(error));
});
const healthyRpcUrls=[rpcUrl];
for(const candidate of fallbackRpcUrls) {
  if(candidate===rpcUrl) continue;
  try {
    const probe=await probeRpc(candidate);
    if(probe.codeHash!==primaryProbe.codeHash) {
      throw new Error("Margin engine runtime bytecode differs from the primary RPC");
    }
    healthyRpcUrls.push(candidate);
    log("info","Margin keeper fallback RPC passed chain and engine checks",{rpcEndpoint:new URL(candidate).host});
  } catch(error) {
    log("warn","Margin keeper fallback RPC excluded from failover",{rpcEndpoint:new URL(candidate).host,error:String(error)});
  }
}
const publicClient=createPublicClient({
  chain,
  transport:fallback(healthyRpcUrls.map(candidate=>http(candidate,{timeout:10000,retryCount:1})))
});
const connectedChainId=await publicClient.getChainId();
if(connectedChainId!==chainId) {
  throw new Error("Fallback RPC transport returned an unexpected chain ID "+connectedChainId);
}
const marketIds=(process.env.TOMAN_MARGIN_MARKET_IDS||"")
  .split(",").map(x=>x.trim()).filter(Boolean);
for(const id of marketIds) {
  if(!/^0x[0-9a-fA-F]{64}$/.test(id)) throw new Error("Invalid market ID in TOMAN_MARGIN_MARKET_IDS: "+id);
}
const refreshMarkets=boolEnv("REFRESH_MARKET_PRICES",false);
const executeLiquidations=boolEnv("EXECUTE_LIQUIDATIONS",false);
const minTransactionConfirmations=positiveInt(
  process.env.MIN_TRANSACTION_CONFIRMATIONS,
  "MIN_TRANSACTION_CONFIRMATIONS",
  10
);
const marketRefreshRetryCooldownMs=positiveInt(
  process.env.MARKET_REFRESH_RETRY_COOLDOWN_MS,
  "MARKET_REFRESH_RETRY_COOLDOWN_MS",
  300000
);
if(minTransactionConfirmations<1||minTransactionConfirmations>100000) {
  throw new Error("MIN_TRANSACTION_CONFIRMATIONS must be from 1 to 100000");
}
const keeperStatePath=resolve(process.env.KEEPER_STATE_PATH?.trim()||"./.state/keeper.json");
const liquidationRetryCooldownMs=positiveInt(
  process.env.LIQUIDATION_RETRY_COOLDOWN_MS,
  "LIQUIDATION_RETRY_COOLDOWN_MS",
  300000
);
const webhook=process.env.ALERT_WEBHOOK_URL?.trim()||"";
const alertCooldownMs=positiveInt(process.env.ALERT_COOLDOWN_MS,"ALERT_COOLDOWN_MS",900000);
const alertRetryBaseMs=positiveInt(process.env.ALERT_RETRY_BASE_MS,"ALERT_RETRY_BASE_MS",30000);
const alertRetryMaxMs=positiveInt(process.env.ALERT_RETRY_MAX_MS,"ALERT_RETRY_MAX_MS",900000);
if(alertRetryMaxMs<alertRetryBaseMs) throw new Error("ALERT_RETRY_MAX_MS must be greater than or equal to ALERT_RETRY_BASE_MS");

if(webhook && !/^https:\/\//i.test(webhook)) throw new Error("ALERT_WEBHOOK_URL must use HTTPS");
const pollInterval=positiveInt(process.env.POLL_INTERVAL_MS,"POLL_INTERVAL_MS",30000);
if(pollInterval<5000) throw new Error("POLL_INTERVAL_MS must be at least 5000ms");
const startId=BigInt(positiveInt(process.env.POSITION_SCAN_START_ID,"POSITION_SCAN_START_ID",1));
const configuredEnd=process.env.POSITION_SCAN_END_ID?.trim()||"";
if(configuredEnd && !/^\d+$/.test(configuredEnd)) throw new Error("POSITION_SCAN_END_ID must be an integer");
const maxScan=positiveInt(process.env.MAX_POSITION_SCAN,"MAX_POSITION_SCAN",5000);
if(maxScan>50000) throw new Error("MAX_POSITION_SCAN may not exceed 50000");
const once=process.argv.includes("--once");

let keeperState={
  version:1,
  chainId,
  engine,
  pendingLiquidations:{},
  pendingMarketRefreshes:{},
  marketRefreshRetryAt:{},
  lastLiquidationAttemptAt:{},
  lastAlertAt:{},
  alertRetryAt:{},
  alertFailureCount:{}
};
try {
  const raw=await readFile(keeperStatePath,"utf8");
  const parsed=JSON.parse(raw);
  if(!parsed||typeof parsed!=="object"||Array.isArray(parsed)) {
    throw new Error("Keeper state must be a JSON object");
  }
  if(parsed.version!==undefined&&parsed.version!==1) {
    throw new Error("Unsupported margin keeper state version");
  }
  const pending=parsed.pendingLiquidations??{};
  const pendingRefreshes=parsed.pendingMarketRefreshes??{};
  const refreshRetryAt=parsed.marketRefreshRetryAt??{};
  const attempts=parsed.lastLiquidationAttemptAt??{};
  const sent=parsed.lastAlertAt??{};
  const retry=parsed.alertRetryAt??{};
  const failures=parsed.alertFailureCount??{};
  for(const [name,value] of [
    ["pendingLiquidations",pending],
    ["pendingMarketRefreshes",pendingRefreshes],
    ["marketRefreshRetryAt",refreshRetryAt],
    ["lastLiquidationAttemptAt",attempts],
    ["lastAlertAt",sent],
    ["alertRetryAt",retry],
    ["alertFailureCount",failures]
  ]) {
    if(!value||typeof value!=="object"||Array.isArray(value)) {
      throw new Error(name+" must be an object");
    }
  }
  if(parsed.chainId!==undefined&&parsed.chainId!==chainId) {
    throw new Error("Margin keeper journal belongs to a different chain ID");
  }
  if(parsed.engine!==undefined) {
    if(typeof parsed.engine!=="string"||!isAddress(parsed.engine)||getAddress(parsed.engine)!==engine) {
      throw new Error("Margin keeper journal belongs to a different engine address");
    }
  }
  if(parsed.version===1&&(parsed.chainId===undefined||parsed.engine===undefined)) {
    throw new Error("Version 1 margin keeper journal is missing its chain/engine identity");
  }
  if(parsed.version===undefined&&Object.keys(pending).length>0&&
    (parsed.chainId===undefined||parsed.engine===undefined)) {
    throw new Error("Legacy journal has pending liquidation hashes but no chain/engine identity; reconcile or archive it manually before startup");
  }
  for(const [positionId,hash] of Object.entries(pending)) {
    if(!/^\d+$/.test(positionId)||typeof hash!=="string"||!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      throw new Error("Keeper state contains an invalid pending liquidation entry");
    }
  }
  for(const [marketId,hash] of Object.entries(pendingRefreshes)) {
    if(!/^0x[0-9a-fA-F]{64}$/.test(marketId)||typeof hash!=="string"||!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      throw new Error("Keeper state contains an invalid pending market refresh entry");
    }
  }
  for(const [marketId,timestamp] of Object.entries(refreshRetryAt)) {
    if(!/^0x[0-9a-fA-F]{64}$/.test(marketId)||!Number.isSafeInteger(timestamp)||timestamp<0) {
      throw new Error("Keeper state contains an invalid market refresh retry timestamp");
    }
  }
  for(const [positionId,timestamp] of Object.entries(attempts)) {
    if(!/^\d+$/.test(positionId)||!Number.isSafeInteger(timestamp)||timestamp<0) {
      throw new Error("Keeper state contains an invalid liquidation attempt timestamp");
    }
  }
  for(const [name,values] of [["lastAlertAt",sent],["alertRetryAt",retry],["alertFailureCount",failures]]) {
    for(const [positionId,value] of Object.entries(values)) {
      if(!/^\d+$/.test(positionId)||!Number.isSafeInteger(value)||value<0) {
        throw new Error("Keeper state contains an invalid "+name+" entry");
      }
    }
  }
  keeperState={
    version:1,
    chainId,
    engine,
    pendingLiquidations:pending,
    pendingMarketRefreshes:pendingRefreshes,
    marketRefreshRetryAt:refreshRetryAt,
    lastLiquidationAttemptAt:attempts,
    lastAlertAt:sent,
    alertRetryAt:retry,
    alertFailureCount:failures
  };
} catch(error) {
  if(error?.code!=="ENOENT") throw new Error("Unable to load margin keeper state: "+String(error));
}
const pendingLiquidations=new Map(Object.entries(keeperState.pendingLiquidations));
const pendingMarketRefreshes=new Map(Object.entries(keeperState.pendingMarketRefreshes??{}));
const marketRefreshRetryAt=new Map(Object.entries(keeperState.marketRefreshRetryAt??{}));
const lastLiquidationAttemptAt=new Map(Object.entries(keeperState.lastLiquidationAttemptAt));
const lastAlertAt=new Map(Object.entries(keeperState.lastAlertAt));
const alertRetryAt=new Map(Object.entries(keeperState.alertRetryAt));
const alertFailureCount=new Map(Object.entries(keeperState.alertFailureCount));
let stateSaving=Promise.resolve();
async function saveKeeperState() {
  const snapshot=JSON.stringify({
    version:1,
    chainId,
    engine,
    pendingLiquidations:Object.fromEntries(pendingLiquidations),
    pendingMarketRefreshes:Object.fromEntries(pendingMarketRefreshes),
    marketRefreshRetryAt:Object.fromEntries(marketRefreshRetryAt),
    lastLiquidationAttemptAt:Object.fromEntries(lastLiquidationAttemptAt),
    lastAlertAt:Object.fromEntries(lastAlertAt),
    alertRetryAt:Object.fromEntries(alertRetryAt),
    alertFailureCount:Object.fromEntries(alertFailureCount)
  },null,2);
  stateSaving=stateSaving.catch(()=>undefined).then(async()=>{
    await mkdir(dirname(keeperStatePath),{recursive:true});
    const temporary=keeperStatePath+".tmp";
    await writeFile(temporary,snapshot,{encoding:"utf8",mode:0o600});
    await rename(temporary,keeperStatePath);
  });
  return stateSaving;
}

async function submitJournaledTransaction(walletClient,functionName,args,pendingMap,pendingKey,label) {
  const account=walletClient.account;
  if(!account) throw new Error(label+" wallet client has no configured account");
  const request=await walletClient.prepareTransactionRequest({
    account,
    chain,
    to:engine,
    data:encodeFunctionData({abi:ABI,functionName,args}),
    value:0n
  });
  const serializedTransaction=await walletClient.signTransaction({...request,account,chain});
  const expectedHash=keccak256(serializedTransaction);
  pendingMap.set(pendingKey,expectedHash);
  await saveKeeperState();
  const submittedHash=await publicClient.sendRawTransaction({serializedTransaction});
  if(submittedHash.toLowerCase()!==expectedHash.toLowerCase()) {
    throw new Error(label+" RPC returned a transaction hash different from the pre-journaled signed transaction");
  }
  return expectedHash;
}

let liquidationWalletClient;
let marketRefreshWalletClient;
if(executeLiquidations) {
  const account=privateKeyToAccount(required("LIQUIDATION_PRIVATE_KEY"));
  liquidationWalletClient=createWalletClient({account,chain,transport:http(rpcUrl)});
  log("warn","LIQUIDATION EXECUTION ENABLED",{account:account.address,engine,chainId});
} else {
  log("info","Liquidation execution is disabled; keeper will not submit liquidation transactions.",{engine,chainId});
}
if(refreshMarkets && marketIds.length===0) throw new Error("REFRESH_MARKET_PRICES=true requires at least one TOMAN_MARGIN_MARKET_IDS entry");
if(refreshMarkets) {
  const account=privateKeyToAccount(required("MARKET_REFRESH_PRIVATE_KEY"));
  marketRefreshWalletClient=createWalletClient({account,chain,transport:http(rpcUrl)});
  log("warn","MARKET REFERENCE REFRESH ENABLED",{account:account.address,engine,chainId,marketIds});
}

async function scanAndRefresh() {
  const startedAt=Date.now();
  let refreshed=0;
  let active=0;
  let healthy=0;
  let liquidatable=0;
  let unavailable=0;
  let executed=0;
  let nextId;

  if(refreshMarkets) {
    for(const marketId of marketIds) {
      const marketKey=marketId.toLowerCase();
      const retryAt=marketRefreshRetryAt.get(marketKey)??0;
      if(Date.now()<retryAt) {
        log("warn","Market refresh remains in retry cooldown",{
          marketId,retryInMs:retryAt-Date.now()
        });
        continue;
      }
      const pendingHash=pendingMarketRefreshes.get(marketKey);
      if(pendingHash) {
        try {
          const priorReceipt=await publicClient.getTransactionReceipt({hash:pendingHash});
          const finality=await transactionReceiptStillCanonicalAndFinal(priorReceipt);
          if(!finality.ok) {
            log("info","Market refresh receipt is not final; duplicate submission suppressed",{
              marketId,transactionHash:pendingHash,confirmations:finality.confirmations,reason:finality.reason
            });
            continue;
          }
          if(priorReceipt.status!=="success") {
            pendingMarketRefreshes.delete(marketKey);
            marketRefreshRetryAt.set(marketKey,Date.now()+marketRefreshRetryCooldownMs);
            await saveKeeperState();
            log("error","Previously submitted market refresh reverted; retry cooldown started",{
              marketId,transactionHash:pendingHash,blockNumber:priorReceipt.blockNumber.toString(),
              retryCooldownMs:marketRefreshRetryCooldownMs
            });
            continue;
          }
          const outcome=marketRefreshOutcome(priorReceipt,marketId);
          if(outcome.circuitBreaker) {
            pendingMarketRefreshes.delete(marketKey);
            marketRefreshRetryAt.set(marketKey,Date.now()+marketRefreshRetryCooldownMs);
            await saveKeeperState();
            log("critical","Market refresh transaction triggered the circuit breaker; reference was not updated",{
              marketId,transactionHash:pendingHash,
              previousPriceWad:outcome.circuitBreaker.previousPriceWad.toString(),
              proposedPriceWad:outcome.circuitBreaker.proposedPriceWad.toString(),
              deviationBps:outcome.circuitBreaker.deviationBps.toString()
            });
            continue;
          }
          if(!outcome.refreshed) {
            pendingMarketRefreshes.delete(marketKey);
            marketRefreshRetryAt.set(marketKey,Date.now()+marketRefreshRetryCooldownMs);
            await saveKeeperState();
            log("error","Market refresh receipt has no matching MarketPriceRefreshed event; success was not assumed",{
              marketId,transactionHash:pendingHash
            });
            continue;
          }
          pendingMarketRefreshes.delete(marketKey);
          marketRefreshRetryAt.delete(marketKey);
          await saveKeeperState();
          refreshed++;
          log("info","Previously submitted market refresh confirmed",{
            marketId,transactionHash:pendingHash,blockNumber:priorReceipt.blockNumber.toString(),
            confirmations:finality.confirmations
          });
          continue;
        } catch(error) {
          log("info","Market refresh receipt is still unavailable; duplicate submission suppressed",{
            marketId,transactionHash:pendingHash,error:String(error)
          });
          continue;
        }
      }
      try {
        const marketSnapshot=await publicClient.readContract({
          address:engine,abi:ABI,functionName:"getMarket",args:[marketId]
        });
        const marketRecord=Array.isArray(marketSnapshot)
          ? marketSnapshot[0]
          : marketSnapshot&&typeof marketSnapshot==="object"&&"market" in marketSnapshot
            ? marketSnapshot.market
            : marketSnapshot;
        const isCircuitBroken=marketRecord&&typeof marketRecord==="object"&&"circuitBroken" in marketRecord
          ? marketRecord.circuitBroken
          : Array.isArray(marketRecord)?marketRecord[5]:undefined;
        if(typeof isCircuitBroken!=="boolean") {
          throw new Error("getMarket returned an unexpected result shape; refusing to refresh price");
        }
        if(isCircuitBroken) {
          log("warn","Market reference refresh skipped because its circuit breaker is active; governance review/reset is required",{
            marketId
          });
          continue;
        }
        const hash=await submitJournaledTransaction(
          marketRefreshWalletClient,"refreshMarketPrice",[marketId],
          pendingMarketRefreshes,marketKey,"Market refresh"
        );
        log("info","Market refresh transaction submitted and journaled",{marketId,transactionHash:hash});
        const receipt=await publicClient.waitForTransactionReceipt({
          hash,confirmations:minTransactionConfirmations
        });
        const finality=await transactionReceiptStillCanonicalAndFinal(receipt);
        if(!finality.ok) {
          log("warn","Market refresh receipt is not final; journal entry retained",{
            marketId,transactionHash:hash,confirmations:finality.confirmations,reason:finality.reason
          });
          continue;
        }
        if(receipt.status!=="success") {
          pendingMarketRefreshes.delete(marketKey);
          marketRefreshRetryAt.set(marketKey,Date.now()+marketRefreshRetryCooldownMs);
          await saveKeeperState();
          throw new Error("refreshMarketPrice transaction reverted; retry cooldown started");
        }
        const outcome=marketRefreshOutcome(receipt,marketId);
        if(outcome.circuitBreaker) {
          pendingMarketRefreshes.delete(marketKey);
          marketRefreshRetryAt.set(marketKey,Date.now()+marketRefreshRetryCooldownMs);
          await saveKeeperState();
          log("critical","Market refresh transaction triggered the circuit breaker; reference was not updated",{
            marketId,transactionHash:hash,
            previousPriceWad:outcome.circuitBreaker.previousPriceWad.toString(),
            proposedPriceWad:outcome.circuitBreaker.proposedPriceWad.toString(),
            deviationBps:outcome.circuitBreaker.deviationBps.toString()
          });
          continue;
        }
        if(!outcome.refreshed) {
          pendingMarketRefreshes.delete(marketKey);
          marketRefreshRetryAt.set(marketKey,Date.now()+marketRefreshRetryCooldownMs);
          await saveKeeperState();
          log("error","Market refresh receipt has no matching MarketPriceRefreshed event; success was not assumed",{
            marketId,transactionHash:hash
          });
          continue;
        }
        pendingMarketRefreshes.delete(marketKey);
        marketRefreshRetryAt.delete(marketKey);
        await saveKeeperState();
        refreshed++;
        log("info","Market reference refreshed",{
          marketId,transactionHash:hash,blockNumber:receipt.blockNumber.toString(),
          confirmations:finality.confirmations
        });
      } catch(error) {
        log("error","Market reference refresh failed",{marketId,error:String(error)});
      }
    }
  }

  nextId=await publicClient.readContract({address:engine,abi:ABI,functionName:"nextPositionId"});
  const lastId=configuredEnd ? BigInt(configuredEnd) : nextId-1n;
  if(lastId<startId) {
    log("info","No positions in configured scan range",{startId:startId.toString(),lastId:lastId.toString()});
  } else {
    const count=lastId-startId+1n;
    if(count>BigInt(maxScan)) {
      throw new Error(
        "Scan range contains "+count+" positions, above MAX_POSITION_SCAN="+maxScan+
        ". Configure a smaller POSITION_SCAN_START_ID / POSITION_SCAN_END_ID shard."
      );
    }
    for(let id=startId;id<=lastId;id++) {
      let position;
      try {
        position=await publicClient.readContract({
          address:engine,abi:ABI,functionName:"positions",args:[id]
        });
      } catch(error) {
        unavailable++;
        log("warn","Position read failed",{positionId:id.toString(),error:String(error)});
        continue;
      }
      const positionKey=id.toString();
      const pendingHash=pendingLiquidations.get(positionKey);
      if(pendingHash) {
        try {
          const priorReceipt=await publicClient.getTransactionReceipt({hash:pendingHash});
          const finality=await transactionReceiptStillCanonicalAndFinal(priorReceipt);
          if(!finality.ok) {
            log("info","Pending liquidation receipt has not reached its configured finality depth; duplicate submission suppressed",{
              positionId:positionKey,transactionHash:pendingHash,confirmations:finality.confirmations,reason:finality.reason
            });
            continue;
          }
          if(priorReceipt.status==="success") {
            const outcome=liquidationOutcome(priorReceipt,id,position.owner);
            if(!outcome.confirmed) {
              log("critical","Successful liquidation receipt lacks one exact PositionLiquidated event; pending hash retained for manual reconciliation",{
                positionId:positionKey,transactionHash:pendingHash,matchingEvents:outcome.eventCount
              });
              continue;
            }
            pendingLiquidations.delete(positionKey);
            lastLiquidationAttemptAt.delete(positionKey);
            executed++;
            log("warn","Previously submitted liquidation confirmed by exact engine event",{
              positionId:positionKey,transactionHash:pendingHash,blockNumber:priorReceipt.blockNumber.toString(),
              confirmations:finality.confirmations,liquidator:outcome.event.liquidator
            });
          } else {
            pendingLiquidations.delete(positionKey);
            lastLiquidationAttemptAt.set(positionKey,Date.now());
            log("error","Previously submitted liquidation reverted; retry cooldown started",{
              positionId:positionKey,transactionHash:pendingHash,blockNumber:priorReceipt.blockNumber.toString(),
              confirmations:finality.confirmations
            });
          }
          await saveKeeperState();
        } catch(error) {
          log("info","Liquidation receipt is still unavailable; duplicate submission suppressed",{
            positionId:positionKey,transactionHash:pendingHash,error:String(error)
          });
        }
        continue;
      }
      if(!position.active) continue;
      active++;
      const marketId=position.marketId;
      if(marketIds.length && !marketIds.some(x=>x.toLowerCase()===marketId.toLowerCase())) continue;

      let health;
      try {
        health=await publicClient.readContract({
          address:engine,abi:ABI,functionName:"getPositionHealth",args:[id]
        });
      } catch(error) {
        unavailable++;
        log("error","Position health unavailable; no liquidation will be attempted",{
          positionId:id.toString(),owner:position.owner,marketId,error:String(error)
        });
        continue;
      }

      if(!health.liquidatable) {
        healthy++;
        const hadAlertState=lastAlertAt.has(positionKey)||alertRetryAt.has(positionKey)||alertFailureCount.has(positionKey);
        lastAlertAt.delete(positionKey);
        alertRetryAt.delete(positionKey);
        alertFailureCount.delete(positionKey);
        if(hadAlertState) await saveKeeperState();
        continue;
      }

      liquidatable++;
      const nowMs=Date.now();
      const lastSent=lastAlertAt.get(positionKey)??0;
      const retryAt=alertRetryAt.get(positionKey)??0;
      const shouldAlert=nowMs-lastSent>=alertCooldownMs&&nowMs>=retryAt;
      const alert={
        type:"toman.margin.position_liquidatable",
        chainId,
        engine,
        positionId:id.toString(),
        owner:position.owner,
        marketId,
        direction:position.isLong?"long":"short",
        notionalWad:position.notionalWad.toString(),
        equityWad:health.equityWad.toString(),
        maintenanceMarginWad:health.maintenanceMarginWad.toString(),
        markPriceWad:health.markPriceWad.toString(),
        executionEnabled:executeLiquidations,
        observedAt:new Date().toISOString()
      };
      log("critical","Position is below its maintenance margin",{
        ...alert,
        equityToman:toman(health.equityWad),
        maintenanceToman:toman(health.maintenanceMarginWad)
      });
      if(shouldAlert) {
        try {
          await sendAlert(webhook,alert);
          lastAlertAt.set(positionKey,nowMs);
          alertRetryAt.delete(positionKey);
          alertFailureCount.delete(positionKey);
          await saveKeeperState();
        } catch(error) {
          const failures=Math.min((alertFailureCount.get(positionKey)??0)+1,10);
          const delay=Math.min(alertRetryBaseMs*(2**(failures-1)),alertRetryMaxMs);
          alertFailureCount.set(positionKey,failures);
          alertRetryAt.set(positionKey,nowMs+delay);
          await saveKeeperState();
          log("error","Alert webhook failed; exponential retry backoff scheduled",{
            positionId:positionKey,failures,retryInMs:delay,error:String(error)
          });
        }
      }

      if(executeLiquidations) {
        const lastAttempt=lastLiquidationAttemptAt.get(positionKey)??0;
        const retryInMs=liquidationRetryCooldownMs-(Date.now()-lastAttempt);
        if(retryInMs>0) {
          log("warn","Liquidation retry is cooling down after a reverted transaction",{
            positionId:positionKey,retryInMs
          });
          continue;
        }
        try {
          const hash=await submitJournaledTransaction(
            liquidationWalletClient,"liquidatePosition",[id],
            pendingLiquidations,positionKey,"Liquidation"
          );
          log("info","Liquidation transaction submitted; receipt journaled",{
            positionId:positionKey,transactionHash:hash
          });
          const receipt=await publicClient.waitForTransactionReceipt({
            hash,confirmations:minTransactionConfirmations
          });
          const finality=await transactionReceiptStillCanonicalAndFinal(receipt);
          if(!finality.ok) {
            log("warn","Liquidation receipt is not final; journal entry retained to suppress duplicate submission",{
              positionId:positionKey,transactionHash:hash,confirmations:finality.confirmations,reason:finality.reason
            });
            continue;
          }
          if(receipt.status!=="success") {
            pendingLiquidations.delete(positionKey);
            lastLiquidationAttemptAt.set(positionKey,Date.now());
            await saveKeeperState();
            throw new Error("Liquidation transaction reverted; retry cooldown started");
          }
          const outcome=liquidationOutcome(receipt,id,position.owner);
          if(!outcome.confirmed) {
            await saveKeeperState();
            log("critical","Successful liquidation receipt lacks one exact PositionLiquidated event; pending hash retained for manual reconciliation",{
              positionId:positionKey,transactionHash:hash,matchingEvents:outcome.eventCount
            });
            continue;
          }
          pendingLiquidations.delete(positionKey);
          lastLiquidationAttemptAt.delete(positionKey);
          await saveKeeperState();
          executed++;
          log("warn","Position liquidation confirmed by exact engine event",{
            positionId:positionKey,transactionHash:hash,blockNumber:receipt.blockNumber.toString(),
            confirmations:finality.confirmations,liquidator:outcome.event.liquidator
          });
        } catch(error) {
          log("error","Liquidation execution failed",{positionId:positionKey,error:String(error)});
        }
      }
    }
  }

  log("info","Margin scan completed",{
    chainId,engine,refreshed,active,healthy,liquidatable,unavailable,executed,
    elapsedMs:Date.now()-startedAt,
    nextPositionId:nextId?.toString()
  });
}

let stopping=false;
process.on("SIGINT",()=>{stopping=true;log("info","SIGINT received; stopping after current scan");});
process.on("SIGTERM",()=>{stopping=true;log("info","SIGTERM received; stopping after current scan");});

const keeperLockPath=keeperStatePath+".lock";
const walletLockDirectory=resolve(process.env.KEEPER_WALLET_LOCK_DIR?.trim()||dirname(keeperStatePath));
const walletAccounts=[liquidationWalletClient?.account?.address,marketRefreshWalletClient?.account?.address]
  .filter(Boolean)
  .map(value=>getAddress(value).toLowerCase());
const walletLockPaths=[...new Set(walletAccounts)]
  .sort()
  .map(account=>resolve(walletLockDirectory,"toman-margin-wallet-"+chainId+"-"+account+".lock"));
let keeperLockHandle;
const walletLockHandles=[];
try {
  await mkdir(dirname(keeperStatePath),{recursive:true});
  await mkdir(walletLockDirectory,{recursive:true});
  keeperLockHandle=await open(keeperLockPath,"wx",0o600);
  await keeperLockHandle.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString(),kind:"journal"}));
  await keeperLockHandle.sync();
  for(const lockPath of walletLockPaths) {
    const handle=await open(lockPath,"wx",0o600);
    walletLockHandles.push({path:lockPath,handle});
    const account=walletAccounts.find(value=>lockPath.endsWith(value+".lock"));
    await handle.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString(),chainId,account,kind:"wallet"}));
    await handle.sync();
  }
} catch(error) {
  for(const item of walletLockHandles) {
    await item.handle.close().catch(()=>undefined);
    await unlink(item.path).catch(()=>undefined);
  }
  if(keeperLockHandle) {
    await keeperLockHandle.close().catch(()=>undefined);
    await unlink(keeperLockPath).catch(()=>undefined);
  }
  if(error?.code==="EEXIST") {
    throw new Error("Another TOMAN margin keeper owns this journal or one of its execution-wallet locks. Verify the recorded PID before removing a stale lock. Set KEEPER_WALLET_LOCK_DIR to the same shared local directory for all shards using the same execution wallet.");
  }
  throw error;
}

try {
  do {
    try {
      await scanAndRefresh();
    } catch(error) {
      log("error","Margin scan failed",{error:String(error)});
    }
    if(once||stopping) break;
    await new Promise(resolve=>setTimeout(resolve,pollInterval));
  } while(!stopping);
} finally {
  for(const item of walletLockHandles) {
    await item.handle.close();
    await unlink(item.path).catch(error=>{
      log("error","Unable to remove margin keeper wallet lock file",{lockPath:item.path,error:String(error)});
    });
  }
  await keeperLockHandle.close();
  await unlink(keeperLockPath).catch(error=>{
    log("error","Unable to remove margin keeper journal lock file",{lockPath:keeperLockPath,error:String(error)});
  });
}

log("info","Margin keeper stopped");
