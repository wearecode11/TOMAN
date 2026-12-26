import {
  BrowserProvider,
  Contract,
  formatUnits,
  getAddress,
  isAddress,
  parseUnits,
  ZeroAddress
} from "ethers";

const CHAIN_ID = 505n;
const ENGINE_DEFAULT = import.meta.env.VITE_TOMAN_MARGIN_ENGINE_ADDRESS || "";
const TOKEN_DEFAULT = import.meta.env.VITE_TOMAN_TOKEN_ADDRESS || "";
const ENGINE_ABI = [
  "function toman() view returns (address)",
  "function insuranceBalance() view returns (uint256)",
  "function reservedInsurance() view returns (uint256)",
  "function totalPositionCollateral() view returns (uint256)",
  "function nextPositionId() view returns (uint256)",
  "function getMarket(bytes32) view returns (tuple(tuple(bytes32 pricePairId,uint16 maxLeverageBps,uint16 maintenanceMarginBps,uint16 tradingFeeBps,uint16 fundingRateBpsPerHour,uint16 liquidatorRewardBps,uint16 maxProfitBps,uint16 maxOracleDeviationBps,uint256 maxOpenInterestWad,bool enabled) config,uint256 openInterestWad,uint256 fundingIndexWad,uint256 lastMarkPriceWad,uint64 fundingUpdatedAt,bool circuitBroken) market)",
  "function emergencySettlementPrices(bytes32) view returns (uint256 priceWad,uint64 validUntil)",
  "function positions(uint256) view returns (address owner,bytes32 marketId,bool isLong,bool active,uint64 openedAt,uint256 collateralWad,uint256 notionalWad,uint256 baseSizeWad,uint256 entryPriceWad,uint256 fundingIndexAtOpenWad,uint256 reservedProfitWad)",
  "function getPositionHealth(uint256) view returns (uint256 equityWad,uint256 maintenanceMarginWad,bool liquidatable,uint256 markPriceWad)",
  "function openPosition(bytes32,bool,uint256,uint256,uint256) returns (uint256)",
  "function closePosition(uint256,uint256) returns (uint256)",
  "function liquidatePosition(uint256) returns (uint256)",
  "function fundInsurance(uint256)",
  "function refreshMarketPrice(bytes32) returns (bool)",
  "event PositionOpened(uint256 indexed positionId,bytes32 indexed marketId,address indexed trader,bool isLong,uint256 notionalWad,uint256 collateralWad,uint256 entryPriceWad,uint256 reservedProfitWad)",
  "event PositionClosed(uint256 indexed positionId,address indexed trader,uint256 exitPriceWad,int256 realizedPnlWad,uint256 fundingPaidWad,uint256 feePaidWad,uint256 payoutWad)",
  "event PositionLiquidated(uint256 indexed positionId,address indexed trader,address indexed liquidator,uint256 markPriceWad,uint256 liquidatorRewardWad,uint256 ownerPayoutWad)"
];
const TOKEN_ABI = [
  "function allowance(address owner,address spender) view returns (uint256)",
  "function approve(address spender,uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)"
];
let provider;
let signer;
let account;
let engine;
let token;
const $ = (id) => document.getElementById(id);
function log(message) {
  $("log").textContent += "\n" + message;
  $("log").scrollTop = $("log").scrollHeight;
}
function fail(error) {
  const message = error?.shortMessage || error?.reason || error?.message || String(error);
  log("ERROR: " + message);
}
function address(value,label) {
  if (!isAddress(value)) throw new Error(label + " is not a valid EVM address.");
  const result=getAddress(value);
  if (result===ZeroAddress) throw new Error(label + " cannot be the zero address.");
  return result;
}
function bytes32(value,label) {
  const normalized=String(value||"").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) throw new Error(label + " must be a bytes32 value.");
  return normalized;
}
function amount(value,label) {
  const normalized=String(value||"").trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(normalized)) {
    throw new Error(label + " must be a positive TOMAN amount with up to 18 decimals.");
  }
  const parsed=parseUnits(normalized,18);
  if(parsed<=0n) throw new Error(label + " must be greater than zero.");
  return parsed;
}
function format(value) {
  const [whole,fraction=""] = formatUnits(value,18).split(".");
  const grouped = BigInt(whole || "0").toLocaleString();
  const trimmed = fraction.slice(0,6).replace(/0+$/,"");
  return trimmed ? grouped + "." + trimmed : grouped;
}
function engineAddress() { return address($("engineAddress").value.trim(),"Margin engine"); }
function tokenAddress() { return address($("tokenAddress").value.trim(),"TOMAN token"); }
function marketId() { return bytes32($("marketId").value,"Market ID"); }
async function connect() {
  if(!window.ethereum) throw new Error("MetaMask or an EIP-1193 wallet is required.");
  provider=new BrowserProvider(window.ethereum);
  signer=await provider.getSigner();
  account=getAddress(await signer.getAddress());
  const network=await provider.getNetwork();
  $("wallet").textContent=account;
  $("network").textContent="Chain "+network.chainId.toString();
  if(network.chainId!==CHAIN_ID) throw new Error("Switch MetaMask to DotOne Smart Chain (chain ID 505).");
  const e=engineAddress(),t=tokenAddress();
  engine=new Contract(e,ENGINE_ABI,signer);
  token=new Contract(t,TOKEN_ABI,signer);
  const configuredToken=getAddress(await engine.toman());
  if(configuredToken!==t) throw new Error("The configured TOMAN token does not match the margin engine's immutable token.");
  log("Connected "+account+" on DotOne. Contract addresses verified against engine.toman().");
}
async function requireWallet() {
  if(!signer) await connect();
  const network=await provider.getNetwork();
  if(network.chainId!==CHAIN_ID) throw new Error("Wrong network. Expected chain ID 505.");
  if(getAddress(await signer.getAddress())!==account) throw new Error("Wallet account changed. Reconnect.");
}
function engineRead() {
  if(!engine) throw new Error("Connect and load verified contracts first.");
  return engine;
}
function tokenRead() {
  if(!token) throw new Error("Connect and load verified contracts first.");
  return token;
}
async function run(action) {
  try { await action(); } catch(error) { fail(error); }
}
async function loadMarket() {
  await requireWallet();
  const id=marketId(), e=engineRead();
  const [decodedMarket,insuranceBalance,reserved,totalPositionCollateral,emergencyPrice]=await Promise.all([
    e.getMarket(id),e.insuranceBalance(),e.reservedInsurance(),e.totalPositionCollateral(),e.emergencySettlementPrices(id)
  ]);
  const m=decodedMarket?.config ? decodedMarket : (decodedMarket?.market ?? decodedMarket?.[0]);
  if(!m?.config) throw new Error("Unexpected getMarket return shape from the deployed engine.");
  const config=m.config;
  const free=insuranceBalance>reserved?insuranceBalance-reserved:0n;
  const emergencyPriceActive=emergencyPrice.priceWad>0n&&BigInt(Math.floor(Date.now()/1000))<=emergencyPrice.validUntil;
  $("marketStatus").value=!config.enabled?"Disabled":m.circuitBroken
    ?(emergencyPriceActive?"Circuit breaker · emergency settlement active":"Circuit breaker · settlement price unavailable")
    :m.lastMarkPriceWad===0n?"Waiting for reference price":"Enabled";
  $("freeInsurance").textContent=format(free);
  $("reservedInsurance").textContent=format(reserved);
  $("openInterest").textContent=format(m.openInterestWad);
  $("markPriceLabel").textContent=emergencyPriceActive?"Emergency settlement price":"Last market reference price";
  $("markPrice").textContent=emergencyPriceActive?format(emergencyPrice.priceWad):(m.lastMarkPriceWad===0n?"—":format(m.lastMarkPriceWad));
  log("Market loaded. max leverage="+(Number(config.maxLeverageBps)/100).toFixed(2)+"x; maintenance="+(Number(config.maintenanceMarginBps)/100).toFixed(2)+"%; total position collateral="+format(totalPositionCollateral)+" TOMAN.");
}
async function refreshMarket() {
  await requireWallet();
  const id=marketId();
  const tx=await engineRead().refreshMarketPrice(id);
  log("Refresh/reference transaction submitted: "+tx.hash);
  const receipt=await tx.wait();
  if(receipt.status!==1) throw new Error("Market price refresh reverted.");
  log("Reference refresh confirmed in block "+receipt.blockNumber+". Reload market state; a large price move can trip the market circuit breaker.");
  await loadMarket();
}
async function approveExact(spender,amountWad) {
  const current=await tokenRead().allowance(account,spender);
  if(current>=amountWad) return;
  const tx=await tokenRead().approve(spender,amountWad);
  log("Exact TOMAN approval submitted: "+tx.hash);
  const receipt=await tx.wait();
  if(receipt.status!==1) throw new Error("TOMAN approval reverted.");
}
async function openPosition() {
  await requireWallet();
  const id=marketId(), e=engineRead(), t=tokenRead();
  const [m,insuranceBalance,reserved]=await Promise.all([
    e.getMarket(id),e.insuranceBalance(),e.reservedInsurance()
  ]);
  if(!m.config.enabled||m.circuitBroken||m.lastMarkPriceWad===0n) {
    throw new Error("Market is not open for new positions or has no healthy reference price.");
  }
  const notional=amount($("notional").value,"Notional");
  const collateral=amount($("collateral").value,"Collateral");
  const limit=amount($("limitPrice").value,"Price limit");
  if($("direction").value==="long"&&m.lastMarkPriceWad>limit) {
    throw new Error("Current reference price is above the long price limit.");
  }
  if($("direction").value==="short"&&m.lastMarkPriceWad<limit) {
    throw new Error("Current reference price is below the short price limit.");
  }
  const minimumMargin=(notional*10000n+BigInt(m.config.maxLeverageBps)-1n)/BigInt(m.config.maxLeverageBps);
  const openingFee=notional*BigInt(m.config.tradingFeeBps)/10000n;
  if(collateral<=openingFee||collateral-openingFee<minimumMargin) {
    throw new Error("Collateral is below the market's initial margin plus opening fee.");
  }
  const profitReserve=notional*BigInt(m.config.maxProfitBps)/10000n;
  const free=insuranceBalance>reserved?insuranceBalance-reserved:0n;
  if(profitReserve>free) throw new Error("Free insurance is below this position's required maximum-profit reserve.");
  await approveExact(await e.getAddress(),collateral);
  const next=await e.nextPositionId();
  const tx=await e.openPosition(id,$("direction").value==="long",notional,collateral,limit);
  log("Open position submitted: "+tx.hash);
  const receipt=await tx.wait();
  if(receipt.status!==1) throw new Error("Open position reverted.");
  let positionId=next;
  for(const entry of receipt.logs) {
    try {
      const parsed=e.interface.parseLog(entry);
      if(parsed?.name==="PositionOpened") { positionId=parsed.args.positionId; break; }
    } catch {}
  }
  $("positionId").value=positionId.toString();
  log("Position #"+positionId.toString()+" opened in block "+receipt.blockNumber+".");
  await inspectPosition();
  await loadMarket();
}
async function inspectPosition() {
  await requireWallet();
  const id=BigInt($("positionId").value.trim());
  if(id<=0n) throw new Error("Enter a valid positive position ID.");
  const e=engineRead();
  const p=await e.positions(id);
  const owner=getAddress(p.owner);
  if(!p.active) {
    $("equity").textContent="—";
    $("maintenance").textContent="—";
    $("positionMark").textContent="—";
    $("liquidationState").textContent="Closed";
    $("liquidationState").className="muted";
    log("Position #"+id+" is closed. Owner="+owner+", original notional="+format(p.notionalWad)+" TOMAN.");
    return;
  }
  const health=await e.getPositionHealth(id);
  $("equity").textContent=format(health.equityWad);
  $("maintenance").textContent=format(health.maintenanceMarginWad);
  $("positionMark").textContent=format(health.markPriceWad);
  $("liquidationState").textContent=health.liquidatable?"LIQUIDATABLE":"Healthy";
  $("liquidationState").className=health.liquidatable?"dangerText":"good";
  log("Position #"+id+" owner="+owner+" active=true direction="+(p.isLong?"long":"short")+
    " notional="+format(p.notionalWad)+" TOMAN, collateral="+format(p.collateralWad)+" TOMAN, entry="+format(p.entryPriceWad)+".");
}
async function closePosition() {
  await requireWallet();
  const id=BigInt($("positionId").value.trim());
  const p=await engineRead().positions(id);
  if(!p.active) throw new Error("Position is already closed.");
  if(getAddress(p.owner)!==account) throw new Error("Only the position owner can close this position.");
  const minimum=$("minPayout").value.trim()?parseUnits($("minPayout").value.trim(),18):0n;
  if(minimum<0n) throw new Error("Minimum payout cannot be negative.");
  const tx=await engineRead().closePosition(id,minimum);
  log("Close submitted: "+tx.hash);
  const receipt=await tx.wait();
  if(receipt.status!==1) throw new Error("Close reverted.");
  log("Position closed in block "+receipt.blockNumber+".");
  await inspectPosition();
  await loadMarket();
}
async function liquidatePosition() {
  await requireWallet();
  const id=BigInt($("positionId").value.trim());
  const health=await engineRead().getPositionHealth(id);
  if(!health.liquidatable) throw new Error("Position is not below maintenance margin.");
  const tx=await engineRead().liquidatePosition(id);
  log("Liquidation submitted: "+tx.hash);
  const receipt=await tx.wait();
  if(receipt.status!==1) throw new Error("Liquidation reverted.");
  log("Position liquidated in block "+receipt.blockNumber+".");
  await inspectPosition();
  await loadMarket();
}
async function fundInsurance() {
  await requireWallet();
  const amountWad=amount($("insuranceAmount").value,"Insurance contribution");
  await approveExact(await engineRead().getAddress(),amountWad);
  const tx=await engineRead().fundInsurance(amountWad);
  log("Insurance contribution submitted: "+tx.hash);
  const receipt=await tx.wait();
  if(receipt.status!==1) throw new Error("Insurance funding reverted.");
  log("Insurance contribution confirmed.");
  await loadMarket();
}
function saveAddresses() {
  const e=engineAddress(),t=tokenAddress();
  localStorage.setItem("toman-margin-addresses",JSON.stringify({engine:e,token:t}));
  log("Contract addresses saved locally in this browser.");
}
$("connect").addEventListener("click",()=>run(connect));
$("saveAddresses").addEventListener("click",()=>run(async()=>{saveAddresses();if(signer)await connect();}));
$("loadMarket").addEventListener("click",()=>run(loadMarket));
$("refreshMarket").addEventListener("click",()=>run(refreshMarket));
$("approveOpen").addEventListener("click",()=>run(openPosition));
$("inspectPosition").addEventListener("click",()=>run(inspectPosition));
$("closePosition").addEventListener("click",()=>run(closePosition));
$("liquidatePosition").addEventListener("click",()=>run(liquidatePosition));
$("fundInsurance").addEventListener("click",()=>run(fundInsurance));
$("engineAddress").value=ENGINE_DEFAULT;
$("tokenAddress").value=TOKEN_DEFAULT;
try {
  const saved=JSON.parse(localStorage.getItem("toman-margin-addresses")||"null");
  if(saved?.engine&&saved?.token) {
    $("engineAddress").value=saved.engine;
    $("tokenAddress").value=saved.token;
  }
} catch {}
if(window.ethereum?.on) {
  window.ethereum.on("accountsChanged",()=>window.location.reload());
  window.ethereum.on("chainChanged",()=>window.location.reload());
}
