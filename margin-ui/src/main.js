import {
  BrowserProvider,
  Contract,
  formatUnits,
  getAddress,
  isAddress,
  parseUnits,
  ZeroAddress,
  TypedDataEncoder,
  verifyTypedData,
  keccak256,
  toUtf8Bytes
} from "ethers";

const CHAIN_ID = 505n;
const ENGINE_DEFAULT = import.meta.env.VITE_TOMAN_MARGIN_ENGINE_ADDRESS || "";
const TOKEN_DEFAULT = import.meta.env.VITE_TOMAN_TOKEN_ADDRESS || "";
const COUNCIL_DEFAULT = import.meta.env.VITE_TOMAN_EMERGENCY_COUNCIL_ADDRESS || "";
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
  "function getPositionFunding(uint256) view returns (uint256 currentFundingIndexWad,uint256 grossFundingDueWad,uint256 fundingPayableWad,uint256 remainingCollateralWad)",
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
const COUNCIL_ABI = [
  "function marginEngine() view returns (address)",
  "function nonce() view returns (uint256)",
  "function emergencySigners(address signer) view returns (bool)",
  "function marginSettlementPriceDigest(bytes32 marketId,uint256 priceWad,uint64 settlementValidUntil,uint64 authorizationValidUntil,bytes32 reasonHash) view returns (bytes32)",
  "function setMarginEmergencySettlementPrice(bytes32 marketId,uint256 priceWad,uint64 settlementValidUntil,uint64 authorizationValidUntil,bytes32 reasonHash,bytes[] signatures)",
  "event EmergencyMarginSettlementPriceSet(bytes32 indexed marketId,uint256 priceWad,uint64 settlementValidUntil,bytes32 indexed reasonHash,uint256 nonce,address submitter,uint8 approvals)"
];
const EMERGENCY_TYPES = {
  EmergencyMarginSettlementPrice: [
    { name:"nonce", type:"uint256" },
    { name:"marketId", type:"bytes32" },
    { name:"priceWad", type:"uint256" },
    { name:"settlementValidUntil", type:"uint64" },
    { name:"authorizationValidUntil", type:"uint64" },
    { name:"reasonHash", type:"bytes32" }
  ]
};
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
    $("fundingGross").textContent="—";
    $("fundingPayable").textContent="—";
    $("collateralAfterFunding").textContent="—";
    $("liquidationState").textContent="Closed";
    $("liquidationState").className="muted";
    log("Position #"+id+" is closed. Owner="+owner+", original notional="+format(p.notionalWad)+" TOMAN.");
    return;
  }
  const health=await e.getPositionHealth(id);
  let funding;
  try {
    funding=await e.getPositionFunding(id);
  } catch(error) {
    throw new Error(
      "Funding preview is unavailable from this deployed engine. Deploy the updated TomanMarginEngine contract before using this panel. "+
      String(error)
    );
  }
  $("fundingGross").textContent=format(funding.grossFundingDueWad);
  $("fundingPayable").textContent=format(funding.fundingPayableWad);
  $("collateralAfterFunding").textContent=format(funding.remainingCollateralWad);
  $("equity").textContent=format(health.equityWad);
  $("maintenance").textContent=format(health.maintenanceMarginWad);
  $("positionMark").textContent=format(health.markPriceWad);
  $("liquidationState").textContent=health.liquidatable?"LIQUIDATABLE":"Healthy";
  $("liquidationState").className=health.liquidatable?"dangerText":"good";
  log("Position #"+id+" owner="+owner+" active=true direction="+(p.isLong?"long":"short")+
    " notional="+format(p.notionalWad)+" TOMAN, collateral="+format(p.collateralWad)+" TOMAN, entry="+format(p.entryPriceWad)+
    ", gross accrued funding="+format(funding.grossFundingDueWad)+" TOMAN, funding payable="+format(funding.fundingPayableWad)+" TOMAN.");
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
function councilAddress() { return address($("councilAddress").value.trim(),"Emergency Council"); }
function emergencyCouncil() {
  if(!provider||!signer) throw new Error("Connect a wallet before using Council actions.");
  return new Contract(councilAddress(),COUNCIL_ABI,signer);
}
const emergencyDomain = (council) => ({
  name:"TOMAN Emergency Council",
  version:"1",
  chainId:Number(CHAIN_ID),
  verifyingContract:council
});
function emergencyStorageKey(digest) { return "toman-margin-emergency-approvals:"+digest.toLowerCase(); }
function readPreparedEmergencyAction() {
  const raw=sessionStorage.getItem("toman-margin-emergency-action");
  if(!raw) throw new Error("Prepare an emergency action first.");
  const value=JSON.parse(raw);
  return {
    ...value,
    nonce:BigInt(value.nonce),
    priceWad:BigInt(value.priceWad),
    settlementValidUntil:BigInt(value.settlementValidUntil),
    authorizationValidUntil:BigInt(value.authorizationValidUntil)
  };
}
function readEmergencyApprovals(digest) {
  try { return JSON.parse(sessionStorage.getItem(emergencyStorageKey(digest))||"[]"); }
  catch { return []; }
}
function writeEmergencyApprovals(digest,approvals) {
  sessionStorage.setItem(emergencyStorageKey(digest),JSON.stringify(approvals));
  $("emergencyActionState").textContent=approvals.length+" of 3 required signatures collected";
}
function emergencyValue(payload) {
  return {
    nonce:payload.nonce,
    marketId:payload.marketId,
    priceWad:payload.priceWad,
    settlementValidUntil:payload.settlementValidUntil,
    authorizationValidUntil:payload.authorizationValidUntil,
    reasonHash:payload.reasonHash
  };
}
function emergencyMessageForDisplay(payload) {
  return JSON.stringify({
    council:payload.council,
    marketId:payload.marketId,
    priceWad:payload.priceWad.toString(),
    settlementValidUntil:payload.settlementValidUntil.toString(),
    authorizationValidUntil:payload.authorizationValidUntil.toString(),
    reasonHash:payload.reasonHash,
    nonce:payload.nonce.toString(),
    digest:payload.digest
  },null,2);
}
async function prepareEmergencyAction() {
  await requireWallet();
  const councilAddr=councilAddress();
  const engineAddr=engineAddress();
  const id=marketId();
  const priceWad=amount($("emergencyPrice").value,"Emergency settlement price");
  const duration=Number($("settlementDuration").value);
  if(!Number.isSafeInteger(duration)||duration<=0||duration>86400) {
    throw new Error("Settlement validity must be between 1 and 86400 seconds.");
  }
  const reason=$("emergencyReason").value.trim();
  if(reason.length<8) throw new Error("Provide an incident reason of at least 8 characters.");
  const market=await engineRead().getMarket(id);
  const decoded=market?.config?market:(market?.market??market?.[0]);
  if(!decoded?.circuitBroken) throw new Error("The market circuit breaker is not active. Emergency settlement override is only available after a breaker.");
  const council=emergencyCouncil();
  const boundEngine=getAddress(await council.marginEngine());
  if(boundEngine!==engineAddr) throw new Error("Emergency Council is not bound to the configured margin engine.");
  const now=BigInt(Math.floor(Date.now()/1000));
  const nonce=await council.nonce();
  const payload={
    council:councilAddr,
    marketId:id,
    priceWad,
    settlementValidUntil:now+BigInt(duration),
    authorizationValidUntil:now+900n,
    reasonHash:keccak256(toUtf8Bytes(reason)),
    nonce
  };
  const domain=emergencyDomain(councilAddr);
  const localDigest=TypedDataEncoder.hash(domain,EMERGENCY_TYPES,{
    nonce:payload.nonce,
    marketId:payload.marketId,
    priceWad:payload.priceWad,
    settlementValidUntil:payload.settlementValidUntil,
    authorizationValidUntil:payload.authorizationValidUntil,
    reasonHash:payload.reasonHash
  });
  const onchainDigest=await council.marginSettlementPriceDigest(
    payload.marketId,payload.priceWad,payload.settlementValidUntil,
    payload.authorizationValidUntil,payload.reasonHash
  );
  if(localDigest.toLowerCase()!==onchainDigest.toLowerCase()) {
    throw new Error("Local EIP-712 digest does not match the deployed Emergency Council.");
  }
  payload.digest=localDigest;
  sessionStorage.setItem("toman-margin-emergency-action",JSON.stringify({
    ...payload,
    nonce:payload.nonce.toString(),
    priceWad:payload.priceWad.toString(),
    settlementValidUntil:payload.settlementValidUntil.toString(),
    authorizationValidUntil:payload.authorizationValidUntil.toString()
  }));
  sessionStorage.removeItem(emergencyStorageKey(localDigest));
  $("emergencyAction").textContent=emergencyMessageForDisplay(payload);
  $("emergencyActionState").textContent="Action prepared; signatures: 0 of 3";
  log("Emergency settlement action prepared for market "+id+". Each signer must review the exact price, expiry and reason independently.");
}
async function signEmergencyAction() {
  await requireWallet();
  const payload=readPreparedEmergencyAction();
  const now=BigInt(Math.floor(Date.now()/1000));
  if(now>payload.authorizationValidUntil) throw new Error("Council signature deadline has expired; prepare a new action.");
  if(now>payload.settlementValidUntil) throw new Error("Settlement-price expiry has passed; prepare a new action.");
  const council=emergencyCouncil();
  const nonce=await council.nonce();
  if(nonce!==payload.nonce) throw new Error("Council nonce changed. Prepare a new action with the current nonce.");
  const enabled=await council.emergencySigners(account);
  if(!enabled) throw new Error("The connected wallet is not one of the five Emergency Council signers.");
  const market=await engineRead().getMarket(payload.marketId);
  const decoded=market?.config?market:(market?.market??market?.[0]);
  if(!decoded?.circuitBroken) throw new Error("Market circuit breaker is no longer active.");
  const domain=emergencyDomain(payload.council);
  const value=emergencyValue(payload);
  const localDigest=TypedDataEncoder.hash(domain,EMERGENCY_TYPES,value);
  const onchainDigest=await council.marginSettlementPriceDigest(
    payload.marketId,payload.priceWad,payload.settlementValidUntil,
    payload.authorizationValidUntil,payload.reasonHash
  );
  if(localDigest.toLowerCase()!==payload.digest.toLowerCase()||onchainDigest.toLowerCase()!==payload.digest.toLowerCase()) {
    throw new Error("Prepared action digest does not match the on-chain Council action.");
  }
  const signature=await signer.signTypedData(domain,EMERGENCY_TYPES,value);
  const recovered=getAddress(verifyTypedData(domain,EMERGENCY_TYPES,value,signature));
  if(recovered!==account) throw new Error("The returned signature does not match the connected Council signer.");
  const approvals=readEmergencyApprovals(payload.digest);
  if(approvals.some(item=>getAddress(item.signer)===account)) throw new Error("This signer has already signed the prepared action.");
  approvals.push({signer:account,signature});
  writeEmergencyApprovals(payload.digest,approvals);
  $("emergencyAction").textContent=emergencyMessageForDisplay(payload)+"\n\nSigners:\n"+approvals.map(x=>x.signer).join("\n");
  log("Emergency Council signature collected from "+account+". Signatures must come from three distinct configured Council signers.");
}
async function submitEmergencyAction() {
  await requireWallet();
  const payload=readPreparedEmergencyAction();
  const now=BigInt(Math.floor(Date.now()/1000));
  if(now>payload.authorizationValidUntil) throw new Error("Council signature deadline has expired.");
  if(now>payload.settlementValidUntil) throw new Error("Settlement-price expiry has passed.");
  const council=emergencyCouncil();
  if((await council.nonce())!==payload.nonce) throw new Error("Council nonce changed; this action cannot be submitted.");
  const approvals=readEmergencyApprovals(payload.digest);
  if(approvals.length<3) throw new Error("At least three distinct Council signatures are required.");
  const value=emergencyValue(payload);
  const domain=emergencyDomain(payload.council);
  const digest=TypedDataEncoder.hash(domain,EMERGENCY_TYPES,value);
  if(digest.toLowerCase()!==payload.digest.toLowerCase()) throw new Error("Prepared digest mismatch.");
  const sorted=[...approvals].sort((a,b)=>a.signer.toLowerCase().localeCompare(b.signer.toLowerCase()));
  const seen=new Set();
  const signatures=[];
  for(const item of sorted) {
    const signerAddress=getAddress(item.signer);
    if(seen.has(signerAddress.toLowerCase())) throw new Error("Duplicate signer in approval set.");
    seen.add(signerAddress.toLowerCase());
    const enabled=await council.emergencySigners(signerAddress);
    if(!enabled) throw new Error("An approval signer is no longer in the Council signer set.");
    const recovered=getAddress(verifyTypedData(domain,EMERGENCY_TYPES,value,item.signature));
    if(recovered!==signerAddress) throw new Error("An approval signature does not match its declared signer.");
    signatures.push(item.signature);
  }
  const onchainDigest=await council.marginSettlementPriceDigest(
    payload.marketId,payload.priceWad,payload.settlementValidUntil,
    payload.authorizationValidUntil,payload.reasonHash
  );
  if(onchainDigest.toLowerCase()!==payload.digest.toLowerCase()) throw new Error("On-chain action digest changed.");
  const tx=await council.setMarginEmergencySettlementPrice(
    payload.marketId,payload.priceWad,payload.settlementValidUntil,
    payload.authorizationValidUntil,payload.reasonHash,signatures
  );
  log("3-of-5 emergency settlement action submitted: "+tx.hash);
  const receipt=await tx.wait();
  if(receipt.status!==1) throw new Error("Emergency Council action reverted.");
  sessionStorage.removeItem("toman-margin-emergency-action");
  sessionStorage.removeItem(emergencyStorageKey(payload.digest));
  $("emergencyActionState").textContent="Emergency settlement price confirmed on-chain.";
  $("emergencyAction").textContent="Action confirmed in block "+receipt.blockNumber+". Reload market state.";
  log("Emergency settlement price confirmed in block "+receipt.blockNumber+".");
  await loadMarket();
}

function saveAddresses() {
  const e=engineAddress(),t=tokenAddress();
  const council=$("councilAddress").value.trim();
  localStorage.setItem("toman-margin-addresses",JSON.stringify({engine:e,token:t,council}));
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
$("prepareEmergency").addEventListener("click",()=>run(prepareEmergencyAction));
$("signEmergency").addEventListener("click",()=>run(signEmergencyAction));
$("submitEmergency").addEventListener("click",()=>run(submitEmergencyAction));
$("engineAddress").value=ENGINE_DEFAULT;
$("tokenAddress").value=TOKEN_DEFAULT;
$("councilAddress").value=COUNCIL_DEFAULT;
try {
  const saved=JSON.parse(localStorage.getItem("toman-margin-addresses")||"null");
  if(saved?.engine&&saved?.token) {
    $("engineAddress").value=saved.engine;
    $("tokenAddress").value=saved.token;
    if(saved.council) $("councilAddress").value=saved.council;
  }
} catch {}
if(window.ethereum?.on) {
  window.ethereum.on("accountsChanged",()=>window.location.reload());
  window.ethereum.on("chainChanged",()=>window.location.reload());
}
