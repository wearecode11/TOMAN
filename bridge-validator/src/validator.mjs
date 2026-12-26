import http from "node:http";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";
import {
  createPublicClient, defineChain, encodeAbiParameters, fallback, getAddress,
  hashTypedData, http as viemHttp, isAddress, keccak256, parseAbi, recoverAddress
} from "viem";

const SRC_ABI=parseAbi([
  "function canonicalMode() view returns (bool)",
  "function originChainId() view returns (uint256)",
  "function routes(uint256) view returns (address peer,uint128 maxTransfer,uint128 dailyLimit,bool enabled)",
  "event BridgeMessageSent(bytes32 indexed messageId,uint8 indexed action,uint256 indexed destinationChainId,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil)"
]);
const DST_ABI=parseAbi([
  "function canonicalMode() view returns (bool)",
  "function originChainId() view returns (uint256)",
  "function signatureThreshold() view returns (uint8)",
  "function validators(address) view returns (bool)",
  "function routes(uint256) view returns (address peer,uint128 maxTransfer,uint128 dailyLimit,bool enabled)",
  "function bridgeMessageDigest((uint8 action,uint256 originChainId,uint256 sourceChainId,uint256 destinationChainId,address sourceBridge,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil) message) view returns (bytes32)",
  "function messageId((uint8 action,uint256 originChainId,uint256 sourceChainId,uint256 destinationChainId,address sourceBridge,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil) message) pure returns (bytes32)",
  "function processedMessages(bytes32) view returns (bool)",
  "function consumedNonces(bytes32) view returns (bool)",
  "function spentPerDay(uint256,uint256) view returns (uint256)"
]);
const TYPES={BridgeMessage:[
  {name:"action",type:"uint8"},{name:"originChainId",type:"uint256"},
  {name:"sourceChainId",type:"uint256"},{name:"destinationChainId",type:"uint256"},
  {name:"sourceBridge",type:"address"},{name:"destinationBridge",type:"address"},
  {name:"sender",type:"address"},{name:"recipient",type:"address"},
  {name:"amount",type:"uint256"},{name:"nonce",type:"uint256"},{name:"validUntil",type:"uint64"}
]};
const ZERO="0x0000000000000000000000000000000000000000";
const KNOWN=new Set(["signed","submitted","deferred","verification_pending","processed","expired","rejected"]);

function req(name){const v=process.env[name]?.trim();if(!v)throw new Error("Missing "+name);return v;}
function int(v,name,def){
  if(v===undefined||v===null||v==="")return def;
  if(!/^\d+$/.test(v))throw new Error(name+" must be an unsigned integer");
  const n=Number(v);if(!Number.isSafeInteger(n)||n<0)throw new Error(name+" is outside the safe integer range");return n;
}
function addr(v,name){if(!isAddress(v))throw new Error(name+" is not a valid address");return getAddress(v);}
function b32(v,name){if(typeof v!=="string"||!/^0x[0-9a-fA-F]{64}$/.test(v))throw new Error(name+" must be bytes32");return v.toLowerCase();}
function uint(v,name,zero=true){if(typeof v!=="string"||!/^(0|[1-9]\d*)$/.test(v))throw new Error(name+" is not a canonical integer");const n=BigInt(v);if(!zero&&n===0n)throw new Error(name+" must be positive");return n;}
function obj(v){return v!==null&&typeof v==="object"&&!Array.isArray(v);}
function log(level,message,fields={}){process.stdout.write(JSON.stringify({time:new Date().toISOString(),level,message,...fields})+"\n");}
function safeUrl(value,label){
  const u=new URL(value);const local=["localhost","127.0.0.1","::1"].includes(u.hostname);
  if(u.protocol!=="https:"&&!(u.protocol==="http:"&&local))throw new Error(label+" must use HTTPS except localhost");
  if(u.username||u.password)throw new Error(label+" must not embed credentials");return u;
}
function toJson(m){return {...m,originChainId:m.originChainId.toString(),sourceChainId:m.sourceChainId.toString(),destinationChainId:m.destinationChainId.toString(),amount:m.amount.toString(),nonce:m.nonce.toString(),validUntil:m.validUntil.toString()};}
function fromJson(m){
  if(!obj(m)||(m.action!==1&&m.action!==2))throw new Error("Invalid stored message");
  return {action:m.action,originChainId:uint(m.originChainId,"originChainId",false),sourceChainId:uint(m.sourceChainId,"sourceChainId",false),
    destinationChainId:uint(m.destinationChainId,"destinationChainId",false),sourceBridge:addr(m.sourceBridge,"sourceBridge"),
    destinationBridge:addr(m.destinationBridge,"destinationBridge"),sender:addr(m.sender,"sender"),recipient:addr(m.recipient,"recipient"),
    amount:uint(m.amount,"amount",false),nonce:uint(m.nonce,"nonce",false),validUntil:uint(m.validUntil,"validUntil",false)};
}
function getNonceKey(m){
  return keccak256(encodeAbiParameters(
    [{type:"uint256"},{type:"uint256"},{type:"address"},{type:"address"},{type:"uint256"}],
    [m.sourceChainId,m.destinationChainId,m.sourceBridge,m.destinationBridge,m.nonce]
  ));
}
class PolicyError extends Error{constructor(code,message,retryAt=0){super(message);this.code=code;this.retryAt=retryAt;}}

const sourceRpc=req("SOURCE_RPC_URL"),destinationRpc=req("DESTINATION_RPC_URL");
const sourceId=int(req("SOURCE_CHAIN_ID"),"SOURCE_CHAIN_ID",0);
const destinationId=int(req("DESTINATION_CHAIN_ID"),"DESTINATION_CHAIN_ID",0);
const originId=int(req("ORIGIN_CHAIN_ID"),"ORIGIN_CHAIN_ID",0);
if(!sourceId||!destinationId||!originId||sourceId===destinationId)throw new Error("Invalid source, destination or origin chain IDs");
if(originId!==sourceId&&originId!==destinationId)throw new Error("Origin chain must be source or destination");
const sourceBridge=addr(req("SOURCE_BRIDGE_ADDRESS"),"SOURCE_BRIDGE_ADDRESS");
const destinationBridge=addr(req("DESTINATION_BRIDGE_ADDRESS"),"DESTINATION_BRIDGE_ADDRESS");
const validator=addr(req("VALIDATOR_ADDRESS"),"VALIDATOR_ADDRESS");
const finalityMode=(process.env.SOURCE_FINALITY_MODE||"confirmations").trim();
if(finalityMode!=="confirmations"&&finalityMode!=="finalized_tag")throw new Error("Invalid SOURCE_FINALITY_MODE");
const minConfirmations=int(process.env.MIN_SOURCE_CONFIRMATIONS,"MIN_SOURCE_CONFIRMATIONS",20);
if(finalityMode==="confirmations"&&(minConfirmations<1||minConfirmations>100000))throw new Error("MIN_SOURCE_CONFIRMATIONS must be 1..100000");
const startBlock=BigInt(int(req("START_BLOCK"),"START_BLOCK",0));
const pollMs=int(process.env.POLL_INTERVAL_MS,"POLL_INTERVAL_MS",10000);
const rangeSize=int(process.env.MAX_BLOCK_RANGE,"MAX_BLOCK_RANGE",1000);
const policyRetryMs=int(process.env.POLICY_RETRY_MS,"POLICY_RETRY_MS",300000);
if(pollMs<3000||pollMs>300000||rangeSize<1||rangeSize>10000||policyRetryMs<30000||policyRetryMs>86400000)throw new Error("Invalid polling, policy retry or scan-range configuration");
const statePath=resolve(process.env.VALIDATOR_STATE_PATH||"./.state/validator.json");
const bind=process.env.VALIDATOR_BIND||"127.0.0.1";
const port=int(process.env.VALIDATOR_PORT,"VALIDATOR_PORT",8791);
if(port<1||port>65535)throw new Error("Invalid VALIDATOR_PORT");
const apiToken=req("VALIDATOR_API_TOKEN");
const signerUrl=safeUrl(req("SIGNER_URL"),"SIGNER_URL");
const signerPath=process.env.SIGNER_PATH||"/v1/sign-typed-data";
const signerTarget=new URL(signerPath,signerUrl);
if(signerTarget.origin!==signerUrl.origin)throw new Error("SIGNER_PATH must use the configured signer origin");
const signerToken=req("SIGNER_BEARER_TOKEN");
const relayerUrl=safeUrl(req("RELAYER_API_URL"),"RELAYER_API_URL");
const relayerTarget=new URL("/v1/approvals",relayerUrl);
const relayerToken=req("RELAYER_API_TOKEN");
for(const [name,value] of [["VALIDATOR_API_TOKEN",apiToken],["SIGNER_BEARER_TOKEN",signerToken],["RELAYER_API_TOKEN",relayerToken]]){
  if(value.length<32)throw new Error(name+" must contain at least 32 characters");
}
const signerTimeout=int(process.env.SIGNER_TIMEOUT_MS,"SIGNER_TIMEOUT_MS",15000);
const relayerTimeout=int(process.env.RELAYER_TIMEOUT_MS,"RELAYER_TIMEOUT_MS",10000);
if(signerTimeout<1000||signerTimeout>60000||relayerTimeout<1000||relayerTimeout>60000)throw new Error("Signer and relayer timeouts must be from 1000 to 60000 ms");

const sourceChain=defineChain({id:sourceId,name:"TOMAN validator source",nativeCurrency:{name:"Gas",symbol:"GAS",decimals:18},rpcUrls:{default:{http:[sourceRpc]}}});
const destinationChain=defineChain({id:destinationId,name:"TOMAN validator destination",nativeCurrency:{name:"Gas",symbol:"GAS",decimals:18},rpcUrls:{default:{http:[destinationRpc]}}});
const sourceFallbacks=(process.env.SOURCE_FALLBACK_RPC_URLS||"").split(",").map(x=>x.trim()).filter(Boolean);
const destinationFallbacks=(process.env.DESTINATION_FALLBACK_RPC_URLS||"").split(",").map(x=>x.trim()).filter(Boolean);
function validateRpc(value,label){
  const u=safeUrl(value,label);return u;
}
for(const u of [sourceRpc,...sourceFallbacks])validateRpc(u,"Source RPC");
for(const u of [destinationRpc,...destinationFallbacks])validateRpc(u,"Destination RPC");

async function checkedClient(primary,alternates,chain,expectedId,bridge,label){
  const urls=[...new Set([primary,...alternates])];
  async function probe(url){
    const c=createPublicClient({chain,transport:viemHttp(url,{timeout:10000,retryCount:0})});
    if(await c.getChainId()!==expectedId)throw new Error("Wrong RPC chain ID");
    const code=await c.getBytecode({address:bridge});if(!code||code==="0x")throw new Error("Bridge bytecode unavailable");
    return keccak256(code);
  }
  const mainHash=await probe(primary);
  const healthy=[primary];
  for(const candidate of urls.slice(1)){
    try{if(await probe(candidate)!==mainHash)throw new Error("Bridge code hash mismatch");healthy.push(candidate);}
    catch(error){log("warn",label+" fallback RPC excluded",{host:new URL(candidate).host,error:String(error)});}
  }
  const client=createPublicClient({chain,transport:fallback(healthy.map(url=>viemHttp(url,{timeout:10000,retryCount:1})))});
  if(await client.getChainId()!==expectedId)throw new Error(label+" fallback chain ID mismatch");
  const code=await client.getBytecode({address:bridge});
  if(!code||keccak256(code)!==mainHash)throw new Error(label+" runtime code hash changed");
  return {client,codeHash:mainHash,rpcCount:healthy.length};
}
const [sourceInfo,destinationInfo]=await Promise.all([
  checkedClient(sourceRpc,sourceFallbacks,sourceChain,sourceId,sourceBridge,"Source"),
  checkedClient(destinationRpc,destinationFallbacks,destinationChain,destinationId,destinationBridge,"Destination")
]);
const source=sourceInfo.client,destination=destinationInfo.client;
const identity={sourceId,destinationId,originId,sourceBridge:sourceBridge.toLowerCase(),destinationBridge:destinationBridge.toLowerCase(),
  validator:validator.toLowerCase(),sourceCodeHash:sourceInfo.codeHash,destinationCodeHash:destinationInfo.codeHash,finalityMode,minConfirmations:finalityMode==="confirmations"?minConfirmations:0};

const [srcCanonical,srcOrigin,srcRoute,dstCanonical,dstOrigin,dstRoute,threshold,enabled]=await Promise.all([
  source.readContract({address:sourceBridge,abi:SRC_ABI,functionName:"canonicalMode"}),
  source.readContract({address:sourceBridge,abi:SRC_ABI,functionName:"originChainId"}),
  source.readContract({address:sourceBridge,abi:SRC_ABI,functionName:"routes",args:[BigInt(destinationId)]}),
  destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"canonicalMode"}),
  destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"originChainId"}),
  destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"routes",args:[BigInt(sourceId)]}),
  destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"signatureThreshold"}),
  destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"validators",args:[validator]})
]);
if(srcOrigin!==BigInt(originId)||dstOrigin!==BigInt(originId)||srcCanonical!==(sourceId===originId)||dstCanonical!==(destinationId===originId))throw new Error("Bridge canonical/origin configuration mismatch");
if(!srcRoute[3]||getAddress(srcRoute[0])!==destinationBridge||!dstRoute[3]||getAddress(dstRoute[0])!==sourceBridge)throw new Error("Configured bridge peers are not enabled symmetrically");
if(Number(threshold)<3||Number(threshold)>10||!enabled)throw new Error("Validator is disabled or destination signature threshold is invalid");

function emptyState(){return {version:1,identity,lastScannedBlock:(startBlock-1n).toString(),messages:{}};}
function validateState(raw){
  if(!obj(raw)||raw.version!==1||JSON.stringify(raw.identity)!==JSON.stringify(identity))throw new Error("Invalid validator state version or chain/bridge identity");
  if(typeof raw.lastScannedBlock!=="string"||! /^-?(0|[1-9]\d*)$/.test(raw.lastScannedBlock))throw new Error("Invalid state scan cursor");
  if(BigInt(raw.lastScannedBlock)<startBlock-1n||!obj(raw.messages))throw new Error("State cursor or messages are invalid");
  const messages={},nonces=new Map();
  for(const [id,item] of Object.entries(raw.messages)){
    b32(id,"Stored message ID");
    if(!obj(item)||!KNOWN.has(item.status))throw new Error("Unknown stored status for "+id);
    const m=fromJson(item.message);
    if(m.sourceChainId!==BigInt(sourceId)||m.destinationChainId!==BigInt(destinationId)||m.originChainId!==BigInt(originId)||m.sourceBridge!==sourceBridge||m.destinationBridge!==destinationBridge)throw new Error("Stored message route mismatch");
    if(!obj(item.source))throw new Error("Missing source event reference");
    uint(item.source.blockNumber,"source block number");b32(item.source.blockHash,"source block hash");b32(item.source.transactionHash,"source transaction hash");
    const nk=getNonceKey(m);if(nonces.has(nk)&&nonces.get(nk)!==id)throw new Error("Duplicate source nonce in validator state");nonces.set(nk,id);
    if(["signed","submitted"].includes(item.status)){
      if(typeof item.signature!=="string"||!/^0x[0-9a-fA-F]{130}$/.test(item.signature))throw new Error("Invalid stored validator signature");
      b32(item.digest,"stored digest");
    }
    if(["deferred","verification_pending"].includes(item.status)&&(!Number.isSafeInteger(item.retryAt)||item.retryAt<0))throw new Error("Invalid validator retry timestamp");
    if(item.status==="verification_pending"&&(!Number.isSafeInteger(item.verificationAttempts)||item.verificationAttempts<1||typeof item.lastVerificationError!=="string"))throw new Error("Invalid pending verification record");
    messages[id]={...item,message:toJson(m)};
  }
  return {version:1,identity,lastScannedBlock:raw.lastScannedBlock,messages};
}

await mkdir(dirname(statePath),{recursive:true});
const lockPath=statePath+".lock";
let lock;
try{
  lock=await open(lockPath,"wx",0o600);
  await lock.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));
  await lock.sync();
}catch(error){
  if(lock){
    await lock.close().catch(()=>undefined);
    await unlink(lockPath).catch(()=>undefined);
  }
  if(error?.code==="EEXIST")throw new Error("Validator state is locked by another process; verify its PID before removing a stale lock");
  throw error;
}
let state;
try{
  try{state=validateState(JSON.parse(await readFile(statePath,"utf8")));}
  catch(error){if(error?.code==="ENOENT")state=emptyState();else throw new Error("Invalid validator state; signing is disabled: "+String(error));}
}catch(error){await lock.close();await unlink(lockPath).catch(()=>undefined);throw error;}
const nonceOwners=new Map(Object.entries(state.messages).map(([id,item])=>[getNonceKey(fromJson(item.message)),id]));
let saving=Promise.resolve();
async function save(){
  const data=JSON.stringify(state,null,2);
  saving=saving.catch(()=>undefined).then(async()=>{
    const tmp=statePath+".tmp";const h=await open(tmp,"w",0o600);
    try{await h.writeFile(data,"utf8");await h.sync();}finally{await h.close();}
    await rename(tmp,statePath);
  });
  return saving;
}
function writeJson(res,status,body){
  const text=JSON.stringify(body);res.writeHead(status,{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff","content-length":Buffer.byteLength(text)});res.end(text);
}
function auth(req){
  const value=(req.headers.authorization||"").replace(/^Bearer /,"");const a=Buffer.from(value),b=Buffer.from(apiToken);
  return a.length===b.length&&timingSafeEqual(a,b);
}
function summary(){
  const counts={signed:0,submitted:0,deferred:0,verification_pending:0,processed:0,expired:0,rejected:0};
  for(const m of Object.values(state.messages))counts[m.status]++;
  return {validator,sourceChainId:sourceId,destinationChainId:destinationId,finalityMode,minConfirmations:finalityMode==="confirmations"?minConfirmations:null,
    cursor:state.lastScannedBlock,messageCount:Object.keys(state.messages).length,counts};
}
async function safeHead(){
  if(finalityMode==="finalized_tag"){
    const b=await source.getBlock({blockTag:"finalized"});if(b.number===null)throw new Error("No finalized source block number");return b.number;
  }
  const head=await source.getBlockNumber(),depth=BigInt(minConfirmations);
  return head>=depth-1n?head-depth+1n:-1n;
}
function fromEvent(logEntry){
  const a=logEntry.args;
  if(addr(a.destinationBridge,"event destination")!==destinationBridge||BigInt(a.destinationChainId??0n)!==BigInt(destinationId))throw new Error("Source event targets a different destination endpoint");
  const action=Number(a.action);if(action!==1&&action!==2)throw new Error("Unsupported bridge action");
  return {action,originChainId:BigInt(originId),sourceChainId:BigInt(sourceId),destinationChainId:BigInt(destinationId),
    sourceBridge,destinationBridge,sender:addr(a.sender,"event sender"),recipient:addr(a.recipient,"event recipient"),
    amount:BigInt(a.amount??0n),nonce:BigInt(a.nonce??0n),validUntil:BigInt(a.validUntil??0n)};
}
function sourceRef(entry){
  if(entry.blockNumber===null||!entry.blockHash||!entry.transactionHash)throw new Error("Source event lacks block/transaction identity");
  return {blockNumber:entry.blockNumber.toString(),blockHash:b32(entry.blockHash,"source block hash"),
    transactionHash:b32(entry.transactionHash,"source transaction hash"),logIndex:entry.logIndex??null};
}
async function verifyAndSign(m,id,ref){
  if(m.action===1&&m.sourceChainId!==m.originChainId)throw new Error("LOCK_AND_MINT must originate on the canonical chain");
  if(m.action===2&&(m.sourceChainId===m.originChainId||m.destinationChainId!==m.originChainId))throw new Error("BURN_AND_RELEASE must return to the canonical chain");
  if(m.amount===0n||m.nonce===0n||m.sender===ZERO||m.recipient===ZERO)throw new Error("Zero amount, nonce or address in bridge message");
  if(await source.getChainId()!==sourceId||await destination.getChainId()!==destinationId)throw new Error("RPC chain ID mismatch");
  const [sc,so,sr,dc,doid,dr,sid,did]=await Promise.all([
    source.readContract({address:sourceBridge,abi:SRC_ABI,functionName:"canonicalMode"}),
    source.readContract({address:sourceBridge,abi:SRC_ABI,functionName:"originChainId"}),
    source.readContract({address:sourceBridge,abi:SRC_ABI,functionName:"routes",args:[BigInt(destinationId)]}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"canonicalMode"}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"originChainId"}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"routes",args:[BigInt(sourceId)]}),
    source.readContract({address:sourceBridge,abi:DST_ABI,functionName:"messageId",args:[m]}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"messageId",args:[m]})
  ]);
  if(so!==BigInt(originId)||doid!==BigInt(originId)||sc!==(sourceId===originId)||dc!==(destinationId===originId))throw new Error("Live bridge origin or canonical mode changed");
  if(!sr[3]||getAddress(sr[0])!==destinationBridge||!dr[3]||getAddress(dr[0])!==sourceBridge)throw new Error("Live bridge peer route is disabled or mismatched");
  if(sid.toLowerCase()!==id||did.toLowerCase()!==id)throw new Error("Event message ID differs from source/destination bridge message ID");
  const exceedsRouteCap=m.amount>sr[1]||m.amount>dr[1];

  const bn=BigInt(ref.blockNumber),tx=b32(ref.transactionHash,"source transaction"),bh=b32(ref.blockHash,"source block hash");
  const [receipt,block,events]=await Promise.all([
    source.getTransactionReceipt({hash:tx}),source.getBlock({blockNumber:bn}),
    source.getContractEvents({address:sourceBridge,abi:SRC_ABI,eventName:"BridgeMessageSent",args:{messageId:id},fromBlock:bn,toBlock:bn})
  ]);
  if(receipt.status!=="success"||receipt.transactionHash.toLowerCase()!==tx||receipt.blockNumber!==bn||receipt.blockHash.toLowerCase()!==bh||block.hash?.toLowerCase()!==bh)throw new Error("Source transaction receipt/block is not canonical and successful");
  const exact=events.filter(e=>{
    const a=e.args;return e.transactionHash?.toLowerCase()===tx&&e.blockHash?.toLowerCase()===bh&&Number(a.action)===m.action&&
      BigInt(a.destinationChainId??0n)===m.destinationChainId&&addr(a.destinationBridge,"event destination")===destinationBridge&&
      addr(a.sender,"event sender")===m.sender&&addr(a.recipient,"event recipient")===m.recipient&&
      BigInt(a.amount??0n)===m.amount&&BigInt(a.nonce??0n)===m.nonce&&BigInt(a.validUntil??0n)===m.validUntil;
  });
  if(exact.length!==1)throw new Error("Source transaction does not contain exactly one exact BridgeMessageSent event");
  let confirmations=null,finalityBlock;
  if(finalityMode==="finalized_tag"){
    const finalized=await source.getBlock({blockTag:"finalized"});
    if(finalized.number===null||finalized.number<bn)throw new Error("Source event is not covered by finalized tag");
    finalityBlock=finalized.number;
  }else{
    const head=await source.getBlockNumber();confirmations=head>=bn?head-bn+1n:0n;
    if(confirmations<BigInt(minConfirmations))throw new Error("Source event has insufficient confirmations");
    finalityBlock=head;
  }
  const recheck=await source.getBlock({blockNumber:bn});
  if(recheck.hash?.toLowerCase()!==bh||finalityBlock<bn)throw new Error("Source block changed during finality check");
  if(m.validUntil<=BigInt(Math.floor(Date.now()/1000)))throw new PolicyError("expired","Bridge message expired after source finality verification");
  if(exceedsRouteCap)throw new PolicyError("route_cap","Message exceeds route transfer cap",Date.now()+policyRetryMs);
  const [processed,member]=await Promise.all([
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"processedMessages",args:[id]}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"validators",args:[validator]})
  ]);
  if(processed)throw new PolicyError("processed","Message already processed on destination");
  if(!member)throw new Error("Validator was disabled on destination");
  if(await destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"consumedNonces",args:[getNonceKey(m)]}))throw new PolicyError("nonce","Destination source nonce is already consumed");
  const head=await destination.getBlock({blockTag:"latest"});
  if(m.validUntil<=head.timestamp)throw new PolicyError("expired","Bridge message is expired at the destination chain timestamp");
  const day=head.timestamp/86400n;
  const spent=await destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"spentPerDay",args:[m.sourceChainId,day]});
  const remaining=spent>=dr[2]?0n:dr[2]-spent;
  if(m.amount>remaining)throw new PolicyError("daily","Daily destination capacity exhausted",Number((day+1n)*86400n*1000n));

  const domain={name:"TOMAN Bridge",version:"1",chainId:destinationId,verifyingContract:destinationBridge};
  const digest=hashTypedData({domain,types:TYPES,primaryType:"BridgeMessage",message:m});
  const onchain=await destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"bridgeMessageDigest",args:[m]});
  if(digest.toLowerCase()!==onchain.toLowerCase())throw new Error("Local and on-chain EIP-712 digests differ");
  const payload={validator,domain,types:TYPES,primaryType:"BridgeMessage",message:toJson(m)};
  const response=await fetch(signerTarget,{method:"POST",redirect:"error",headers:{"content-type":"application/json","authorization":"Bearer "+signerToken},
    body:JSON.stringify(payload),signal:AbortSignal.timeout(signerTimeout)});
  if(!response.ok)throw new Error("Signer returned HTTP "+response.status);
  const raw=await response.text();if(Buffer.byteLength(raw)>16384)throw new Error("Signer response too large");
  const result=JSON.parse(raw);
  if(!obj(result)||typeof result.signature!=="string"||!/^0x[0-9a-fA-F]{130}$/.test(result.signature))throw new Error("Signer response has no valid 65-byte signature");
  if(getAddress(await recoverAddress({hash:digest,signature:result.signature}))!==validator)throw new Error("Signer signature does not recover the configured validator");
  const [stillMember,currentDigest,sourceAgain,sourceRouteAgain,destinationRouteAgain,processedAgain,nonceConsumedAgain]=await Promise.all([
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"validators",args:[validator]}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"bridgeMessageDigest",args:[m]}),
    source.getBlock({blockNumber:bn}),
    source.readContract({address:sourceBridge,abi:SRC_ABI,functionName:"routes",args:[BigInt(destinationId)]}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"routes",args:[BigInt(sourceId)]}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"processedMessages",args:[id]}),
    destination.readContract({address:destinationBridge,abi:DST_ABI,functionName:"consumedNonces",args:[getNonceKey(m)]})
  ]);
  if(!stillMember||currentDigest.toLowerCase()!==digest.toLowerCase()||sourceAgain.hash?.toLowerCase()!==bh||
    !sourceRouteAgain[3]||getAddress(sourceRouteAgain[0])!==destinationBridge||
    !destinationRouteAgain[3]||getAddress(destinationRouteAgain[0])!==sourceBridge||
    processedAgain||nonceConsumedAgain)throw new Error("Validator, route, replay or source state changed during signing");
  if(finalityMode==="finalized_tag"){
    const finalityAgain=await source.getBlock({blockTag:"finalized"});
    if(finalityAgain.number===null||finalityAgain.number<bn)throw new Error("Source finalized tag regressed during external signing");
  }else{
    const headAgain=await source.getBlockNumber();
    if((headAgain>=bn?headAgain-bn+1n:0n)<BigInt(minConfirmations))throw new Error("Source confirmation depth regressed during external signing");
  }
  const destinationHeadAgain=await destination.getBlock({blockTag:"latest"});
  if(m.validUntil<=destinationHeadAgain.timestamp)throw new PolicyError("expired","Bridge message expired while the external signer was processing");
  const destinationDayAgain=destinationHeadAgain.timestamp/86400n;
  const destinationSpentAgain=await destination.readContract({
    address:destinationBridge,abi:DST_ABI,functionName:"spentPerDay",args:[m.sourceChainId,destinationDayAgain]
  });
  const destinationRemainingAgain=destinationSpentAgain>=destinationRouteAgain[2]?0n:destinationRouteAgain[2]-destinationSpentAgain;
  if(m.amount>destinationRemainingAgain){
    throw new PolicyError("daily","Destination daily transfer capacity was consumed during external signing",Number((destinationDayAgain+1n)*86400n*1000n));
  }
  return {signature:result.signature,digest,confirmations:confirmations?.toString()??null,finalizedBlock:finalityMode==="finalized_tag"?finalityBlock.toString():null};
}
async function processEvent(entry){
  const m=fromEvent(entry),id=b32(entry.args.messageId,"message ID"),ref=sourceRef(entry);
  const nonce=getNonceKey(m),nonceOwner=nonceOwners.get(nonce);
  if(nonceOwner&&nonceOwner!==id)throw new Error("Different source messages reuse one route nonce");
  if(state.messages[id]){
    const old=state.messages[id];
    if(JSON.stringify(old.message)!==JSON.stringify(toJson(m))||old.source.transactionHash!==ref.transactionHash||old.source.blockHash!==ref.blockHash)throw new Error("Message ID collision with different source data");
    return;
  }
  try{
    const signed=await verifyAndSign(m,id,ref);
    state.messages[id]={message:toJson(m),source:ref,status:"signed",validator,signature:signed.signature,digest:signed.digest,
      confirmations:signed.confirmations,finalizedBlock:signed.finalizedBlock,signedAt:new Date().toISOString(),submitAttempts:0,nextSubmitAt:0};
    nonceOwners.set(nonce,id);
    await save();
    log("info","Bridge message verified and signed",{messageId:id,blockNumber:ref.blockNumber});
  }catch(error){
    const policy=error instanceof PolicyError;
    const status=policy
      ? error.code==="daily"||error.code==="route_cap"?"deferred":error.code==="processed"||error.code==="nonce"?"processed":error.code==="expired"?"expired":"rejected"
      : "verification_pending";
    const record={message:toJson(m),source:ref,status};
    if(policy){
      record.policyCode=error.code;
      record.policyReason=error.message;
      record.retryAt=error.retryAt||0;
    }else{
      record.verificationAttempts=1;
      record.retryAt=Date.now()+pollMs;
      record.lastVerificationError=String(error).slice(0,1000);
    }
    state.messages[id]=record;
    nonceOwners.set(nonce,id);
    await save();
    log(policy?"info":"warn",policy?"Message was not signed under validator policy":"Message saved for verification retry",{
      messageId:id,status,reason:String(error.message||error)
    });
  }
}
async function retryPendingMessages(){
  for(const [id,item] of Object.entries(state.messages)){
    if(!["deferred","verification_pending"].includes(item.status)||Date.now()<item.retryAt)continue;
    try{
      const signed=await verifyAndSign(fromJson(item.message),id,item.source);
      Object.assign(item,{status:"signed",validator,signature:signed.signature,digest:signed.digest,confirmations:signed.confirmations,
        finalizedBlock:signed.finalizedBlock,signedAt:new Date().toISOString(),submitAttempts:0,nextSubmitAt:0});
      delete item.retryAt;delete item.policyCode;delete item.policyReason;delete item.verificationAttempts;delete item.lastVerificationError;
      await save();
      log("info","Previously pending message now verified and signed",{messageId:id});
    }catch(error){
      if(error instanceof PolicyError){
        if(error.code==="daily"||error.code==="route_cap"){
          item.status="deferred";
          item.retryAt=error.retryAt||Date.now()+policyRetryMs;
          item.policyCode=error.code;
          item.policyReason=error.message;
        }else{
          item.status=error.code==="expired"?"expired":error.code==="processed"||error.code==="nonce"?"processed":"rejected";
          item.policyCode=error.code;
          item.policyReason=error.message;
          delete item.retryAt;
          delete item.verificationAttempts;
          delete item.lastVerificationError;
        }
      }else{
        const attempts=Math.min((item.verificationAttempts||0)+1,10);
        item.status="verification_pending";
        item.verificationAttempts=attempts;
        item.retryAt=Date.now()+Math.min(15000*(2**(attempts-1)),900000);
        item.lastVerificationError=String(error).slice(0,1000);
      }
      await save();
      log("warn","Pending bridge message remains unsigned",{messageId:id,status:item.status,retryAt:item.retryAt,error:String(error)});
    }
  }
}
async function submitSigned(){
  for(const [id,item] of Object.entries(state.messages)){
    if(item.status!=="signed"||Date.now()<(item.nextSubmitAt||0))continue;
    if(fromJson(item.message).validUntil<=BigInt(Math.floor(Date.now()/1000))){
      item.status="expired";item.policyReason="Message expired before relayer accepted the approval";await save();continue;
    }
    try{
      const response=await fetch(relayerTarget,{method:"POST",redirect:"error",headers:{"content-type":"application/json","authorization":"Bearer "+relayerToken},
        body:JSON.stringify({messageId:id,validator,signature:item.signature}),signal:AbortSignal.timeout(relayerTimeout)});
      const text=await response.text();if(Buffer.byteLength(text)>16384)throw new Error("Relayer response too large");
      if(!response.ok)throw new Error("Relayer HTTP "+response.status+": "+text.slice(0,500));
      item.status="submitted";item.submittedAt=new Date().toISOString();item.relayerResponse=JSON.parse(text);await save();
      log("info","Approval accepted by bridge relayer",{messageId:id});
    }catch(error){
      const attempts=Math.min((item.submitAttempts||0)+1,10);
      item.submitAttempts=attempts;item.nextSubmitAt=Date.now()+Math.min(30000*2**(attempts-1),900000);item.lastSubmitError=String(error).slice(0,500);
      await save();log("warn","Relayer submission failed; persisted signature retained",{messageId:id,retryInMs:item.nextSubmitAt-Date.now()});
    }
  }
}
async function scan(){
  let safe;
  if(finalityMode==="finalized_tag"){
    const b=await source.getBlock({blockTag:"finalized"});if(b.number===null)throw new Error("RPC has no finalized block number");safe=b.number;
  }else{
    const head=await source.getBlockNumber(),depth=BigInt(minConfirmations);safe=head>=depth-1n?head-depth+1n:-1n;
  }
  let cursor=BigInt(state.lastScannedBlock);
  while(cursor<safe){
    const from=cursor+1n,to=from+BigInt(rangeSize)-1n<safe?from+BigInt(rangeSize)-1n:safe;
    const events=await source.getContractEvents({address:sourceBridge,abi:SRC_ABI,eventName:"BridgeMessageSent",fromBlock:from,toBlock:to});
    for(const entry of events){
      try{await processEvent(entry);}
      catch(error){log("error","Event verification failed; scan cursor not advanced",{block:entry.blockNumber?.toString(),tx:entry.transactionHash,error:String(error)});throw error;}
    }
    state.lastScannedBlock=to.toString();cursor=to;await save();
  }
}
function status(){
  const counts={signed:0,submitted:0,deferred:0,verification_pending:0,processed:0,expired:0,rejected:0};
  for(const item of Object.values(state.messages))counts[item.status]++;
  return {validator,sourceChainId:sourceId,destinationChainId:destinationId,finalityMode,minConfirmations:finalityMode==="confirmations"?minConfirmations:null,
    cursor:state.lastScannedBlock,messageCount:Object.keys(state.messages).length,counts};
}
const server=http.createServer((request,response)=>{
  const url=new URL(request.url||"/","http://localhost");
  if(request.method==="GET"&&url.pathname==="/health"){writeJson(response,200,{ok:true,sourceChainId:sourceId,destinationChainId:destinationId,cursor:state.lastScannedBlock});return;}
  if(!auth(request)){writeJson(response,401,{error:"Unauthorized"});return;}
  if(request.method==="GET"&&url.pathname==="/v1/status"){writeJson(response,200,status());return;}
  writeJson(response,404,{error:"Not found"});
});
function writeJson(res,code,body){const value=JSON.stringify(body);res.writeHead(code,{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff","content-length":Buffer.byteLength(value)});res.end(value);}
function auth(req){const h=req.headers.authorization||"",v=h.startsWith("Bearer ")?h.slice(7):"",a=Buffer.from(v),b=Buffer.from(apiToken);return a.length===b.length&&timingSafeEqual(a,b);}
server.headersTimeout=10000;server.requestTimeout=15000;server.keepAliveTimeout=5000;server.maxHeadersCount=32;
const once=process.argv.includes("--once");
let stopping=false;
process.on("SIGINT",()=>{stopping=true;if(server.listening)server.close();log("info","SIGINT received");});
process.on("SIGTERM",()=>{stopping=true;if(server.listening)server.close();log("info","SIGTERM received");});
try{
  if(!once){
    await new Promise((resolve,reject)=>{
      const onError=error=>{server.off("listening",onListening);reject(error);};
      const onListening=()=>{
        server.off("error",onError);
        log("info","TOMAN validator API listening",{bind,port});
        resolve();
      };
      server.once("error",onError);
      server.once("listening",onListening);
      server.listen(port,bind);
    });
  }
  log("info","Validator started without a local private key",{validator,sourceId,destinationId,threshold:Number(threshold),sourceRpcCount:sourceInfo.rpcCount,destinationRpcCount:destinationInfo.rpcCount});
  do{
    try{await scan();await retryPendingMessages();await submitSigned();log("info","Validator scan cycle completed",{cursor:state.lastScannedBlock});}
    catch(error){log("error","Validator cycle failed; cursor remains at last committed block",{error:String(error)});}
    if(once||stopping)break;
    await new Promise(resolve=>setTimeout(resolve,pollMs));
  }while(!stopping);
}finally{
  if(server.listening)await new Promise(resolve=>server.close(resolve));
  await saving.catch(()=>undefined);await lock.close();
  await unlink(lockPath).catch(error=>log("error","Could not remove validator lock",{error:String(error)}));
}
log("info","TOMAN validator stopped");
