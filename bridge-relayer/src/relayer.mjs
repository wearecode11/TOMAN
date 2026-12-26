import http from "node:http";
import { readFile, mkdir, open, unlink, writeFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  decodeEventLog,
  encodeFunctionData,
  fallback,
  getAddress,
  http as viemHttp,
  keccak256,
  isAddress,
  parseAbi,
  recoverAddress
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const MESSAGE_TUPLE="(uint8 action,uint256 originChainId,uint256 sourceChainId,uint256 destinationChainId,address sourceBridge,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil)";
const SOURCE_ABI=parseAbi([
  "function canonicalMode() view returns (bool)",
  "function originChainId() view returns (uint256)",
  "function routes(uint256 chainId) view returns (address peer,uint128 maxTransfer,uint128 dailyLimit,bool enabled)",
  "event BridgeMessageSent(bytes32 indexed messageId,uint8 indexed action,uint256 indexed destinationChainId,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil)"
]);
const DESTINATION_ABI=parseAbi([
  "function canonicalMode() view returns (bool)",
  "function originChainId() view returns (uint256)",
  "function signatureThreshold() view returns (uint8)",
  "function validators(address) view returns (bool)",
  "function routes(uint256 chainId) view returns (address peer,uint128 maxTransfer,uint128 dailyLimit,bool enabled)",
  "function bridgeMessageDigest("+MESSAGE_TUPLE+" message) view returns (bytes32)",
  "function messageId("+MESSAGE_TUPLE+" message) pure returns (bytes32)",
  "function processedMessages(bytes32 messageId) view returns (bool)",
  "function completeLock("+MESSAGE_TUPLE+" message,bytes[] signatures)",
  "function completeBurn("+MESSAGE_TUPLE+" message,bytes[] signatures)",
  "event BridgeMessageExecuted(bytes32 indexed messageId,uint8 indexed action,uint256 indexed sourceChainId,address recipient,uint256 amount,uint8 approvals)"
]);

function required(name){
  const value=process.env[name]?.trim();
  if(!value)throw new Error("Missing required environment variable "+name);
  return value;
}
function positiveInt(value,name,fallback){
  if(value===undefined||value===null||value==="")return fallback;
  if(!/^\d+$/.test(value))throw new Error(name+" must be an integer");
  const n=Number(value);
  if(!Number.isSafeInteger(n)||n<0)throw new Error(name+" is outside the safe integer range");
  return n;
}
function validAddress(value,name){
  if(!isAddress(value))throw new Error(name+" is not a valid EVM address");
  return getAddress(value);
}
function log(level,message,fields={}){
  process.stdout.write(JSON.stringify({time:new Date().toISOString(),level,message,...fields})+"\n");
}
function messageToJson(message){
  return {
    action:Number(message.action),
    originChainId:message.originChainId.toString(),
    sourceChainId:message.sourceChainId.toString(),
    destinationChainId:message.destinationChainId.toString(),
    sourceBridge:message.sourceBridge,
    destinationBridge:message.destinationBridge,
    sender:message.sender,
    recipient:message.recipient,
    amount:message.amount.toString(),
    nonce:message.nonce.toString(),
    validUntil:message.validUntil.toString()
  };
}
function messageFromJson(message){
  return {
    action:Number(message.action),
    originChainId:BigInt(message.originChainId),
    sourceChainId:BigInt(message.sourceChainId),
    destinationChainId:BigInt(message.destinationChainId),
    sourceBridge:getAddress(message.sourceBridge),
    destinationBridge:getAddress(message.destinationBridge),
    sender:getAddress(message.sender),
    recipient:getAddress(message.recipient),
    amount:BigInt(message.amount),
    nonce:BigInt(message.nonce),
    validUntil:BigInt(message.validUntil)
  };
}
function bytes32(value,name){
  if(typeof value!=="string"||!/^0x[0-9a-fA-F]{64}$/.test(value))throw new Error(name+" must be bytes32");
  return value.toLowerCase();
}

const sourceRpc=required("SOURCE_RPC_URL");
const destinationRpc=required("DESTINATION_RPC_URL");
const sourceChainId=BigInt(positiveInt(required("SOURCE_CHAIN_ID"),"SOURCE_CHAIN_ID",0));
const destinationChainId=BigInt(positiveInt(required("DESTINATION_CHAIN_ID"),"DESTINATION_CHAIN_ID",0));
const originChainId=BigInt(positiveInt(required("ORIGIN_CHAIN_ID"),"ORIGIN_CHAIN_ID",0));
if(sourceChainId===destinationChainId)throw new Error("Source and destination chain IDs must differ");
if(sourceChainId===0n||destinationChainId===0n||originChainId===0n)throw new Error("Chain IDs must be positive");
if(originChainId!==sourceChainId&&originChainId!==destinationChainId)throw new Error("Origin chain must be the source or destination chain for this single-hop process");
const sourceBridge=validAddress(required("SOURCE_BRIDGE_ADDRESS"),"SOURCE_BRIDGE_ADDRESS");
const destinationBridge=validAddress(required("DESTINATION_BRIDGE_ADDRESS"),"DESTINATION_BRIDGE_ADDRESS");
const minConfirmations=positiveInt(process.env.MIN_SOURCE_CONFIRMATIONS,"MIN_SOURCE_CONFIRMATIONS",20);
if(minConfirmations<1||minConfirmations>100000)throw new Error("MIN_SOURCE_CONFIRMATIONS must be from 1 to 100000");
const minDestinationConfirmations=positiveInt(
  process.env.MIN_DESTINATION_CONFIRMATIONS,
  "MIN_DESTINATION_CONFIRMATIONS",
  20
);
if(minDestinationConfirmations<1||minDestinationConfirmations>100000) {
  throw new Error("MIN_DESTINATION_CONFIRMATIONS must be from 1 to 100000");
}
const destinationFinalityMode=(process.env.DESTINATION_FINALITY_MODE?.trim()||"confirmations").toLowerCase();
if(destinationFinalityMode!=="confirmations"&&destinationFinalityMode!=="finalized_tag") {
  throw new Error("DESTINATION_FINALITY_MODE must be confirmations or finalized_tag");
}
const sourceFinalityMode=(process.env.SOURCE_FINALITY_MODE?.trim()||"confirmations").toLowerCase();
if(sourceFinalityMode!=="confirmations"&&sourceFinalityMode!=="finalized_tag") {
  throw new Error("SOURCE_FINALITY_MODE must be confirmations or finalized_tag");
}
const pollInterval=positiveInt(process.env.POLL_INTERVAL_MS,"POLL_INTERVAL_MS",10000);
if(pollInterval<3000)throw new Error("POLL_INTERVAL_MS must be at least 3000ms");
const startBlock=BigInt(positiveInt(process.env.START_BLOCK,"START_BLOCK",0));
const statePath=resolve(process.env.RELAYER_STATE_PATH?.trim()||"./.state/relayer.json");
const relayerLockPath=statePath+".lock";
let relayerLockHandle;
const bindAddress=process.env.RELAYER_BIND?.trim()||"127.0.0.1";
const port=positiveInt(process.env.RELAYER_PORT,"RELAYER_PORT",8790);
if(port<1||port>65535)throw new Error("RELAYER_PORT is invalid");
const apiToken=required("RELAYER_API_TOKEN");
if(apiToken.length<32)throw new Error("RELAYER_API_TOKEN must contain at least 32 characters");
const configuredPrivateKey=process.env.PRIVATE_KEY?.trim()||"";

const sourceFallbackUrls=(process.env.SOURCE_FALLBACK_RPC_URLS||"").split(",").map(x=>x.trim()).filter(Boolean);
const destinationFallbackUrls=(process.env.DESTINATION_FALLBACK_RPC_URLS||"").split(",").map(x=>x.trim()).filter(Boolean);
function validateRpcUrl(value,label){
  let parsed;
  try{parsed=new URL(value);}catch{throw new Error(label+" contains an invalid URL");}
  const localHosts=new Set(["localhost","127.0.0.1","::1"]);
  if(parsed.protocol!=="https:"&&!(parsed.protocol==="http:"&&localHosts.has(parsed.hostname))){
    throw new Error(label+" must use HTTPS except for localhost development");
  }
  if(parsed.username||parsed.password)throw new Error(label+" must not embed credentials in the URL");
}
for(const candidate of [sourceRpc,...sourceFallbackUrls])validateRpcUrl(candidate,"SOURCE RPC URL");
for(const candidate of [destinationRpc,...destinationFallbackUrls])validateRpcUrl(candidate,"DESTINATION RPC URL");
const sourceChain=defineChain({
  id:Number(sourceChainId),name:"TOMAN source chain",
  nativeCurrency:{name:"Native gas token",symbol:"GAS",decimals:18},
  rpcUrls:{default:{http:[sourceRpc,...sourceFallbackUrls]}}
});
const destinationChain=defineChain({
  id:Number(destinationChainId),name:"TOMAN destination chain",
  nativeCurrency:{name:"Native gas token",symbol:"GAS",decimals:18},
  rpcUrls:{default:{http:[destinationRpc,...destinationFallbackUrls]}}
});
async function checkedReadClient(primaryUrl,fallbackUrls,chain,expectedChainId,bridgeAddress,label){
  const candidates=[...new Set([primaryUrl,...fallbackUrls])];
  async function probe(candidate){
    const client=createPublicClient({chain,transport:viemHttp(candidate,{timeout:10000,retryCount:0})});
    const actualChainId=await client.getChainId();
    if(BigInt(actualChainId)!==expectedChainId)throw new Error("RPC chain ID "+actualChainId+" does not match "+expectedChainId);
    const code=await client.getBytecode({address:bridgeAddress});
    if(!code||code==="0x")throw new Error("Bridge endpoint bytecode is unavailable from this RPC");
    return {client,codeHash:keccak256(code)};
  }
  const primary=await probe(primaryUrl).catch(error=>{
    throw new Error(label+" primary RPC preflight failed: "+String(error));
  });
  const healthy=[primaryUrl];
  for(const candidate of candidates){
    if(candidate===primaryUrl)continue;
    try{
      const result=await probe(candidate);
      if(result.codeHash!==primary.codeHash)throw new Error("Bridge runtime bytecode differs from primary RPC");
      healthy.push(candidate);
      log("info",label+" fallback RPC passed chain and bridge checks",{rpcEndpoint:new URL(candidate).host});
    }catch(error){
      log("warn",label+" fallback RPC excluded from failover",{rpcEndpoint:new URL(candidate).host,error:String(error)});
    }
  }
  return {
    client:createPublicClient({
      chain,
      transport:fallback(healthy.map(url=>viemHttp(url,{timeout:10000,retryCount:1})))
    }),
    healthyUrls:healthy
  };
}
const [sourceRead,destinationRead]=await Promise.all([
  checkedReadClient(sourceRpc,sourceFallbackUrls,sourceChain,sourceChainId,sourceBridge,"Source"),
  checkedReadClient(destinationRpc,destinationFallbackUrls,destinationChain,destinationChainId,destinationBridge,"Destination")
]);
const sourceClient=sourceRead.client;
const destinationClient=destinationRead.client;
const destinationWriteClient=createPublicClient({
  chain:destinationChain,
  transport:viemHttp(destinationRpc,{timeout:10000,retryCount:0})
});
const [actualSourceChainId,actualDestinationChainId]=await Promise.all([
  sourceClient.getChainId(),
  destinationClient.getChainId()
]);
if(BigInt(actualSourceChainId)!==sourceChainId)throw new Error("Source fallback transport returned an unexpected chain ID");
if(BigInt(actualDestinationChainId)!==destinationChainId)throw new Error("Destination fallback transport returned an unexpected chain ID");
if(sourceFinalityMode==="finalized_tag") {
  const finalizedBlock=await sourceClient.getBlock({blockTag:"finalized"});
  if(finalizedBlock.number===null)throw new Error("Source RPC returned no block number for the finalized tag");
}
if(destinationFinalityMode==="finalized_tag") {
  const finalizedBlock=await destinationClient.getBlock({blockTag:"finalized"});
  if(finalizedBlock.number===null)throw new Error("Destination RPC returned no block number for the finalized tag");
}
const [sourceCanonicalMode,sourceOriginChainId]=await Promise.all([
  sourceClient.readContract({address:sourceBridge,abi:SOURCE_ABI,functionName:"canonicalMode"}),
  sourceClient.readContract({address:sourceBridge,abi:SOURCE_ABI,functionName:"originChainId"})
]);
if(sourceOriginChainId!==originChainId)throw new Error("Source bridge originChainId does not match ORIGIN_CHAIN_ID");
if(sourceCanonicalMode!==(sourceChainId===originChainId))throw new Error("Source bridge canonicalMode does not match configured route direction");
const sourceRoute=await sourceClient.readContract({
  address:sourceBridge,abi:SOURCE_ABI,functionName:"routes",args:[destinationChainId]
});
if(!sourceRoute[3])throw new Error("Source bridge route is not enabled");
if(getAddress(sourceRoute[0])!==destinationBridge)throw new Error("Source bridge route peer does not match DESTINATION_BRIDGE_ADDRESS");
const walletAccount=configuredPrivateKey?privateKeyToAccount(configuredPrivateKey):undefined;
const walletClient=walletAccount?createWalletClient({
  account:walletAccount,chain:destinationChain,transport:viemHttp(destinationRpc)
}):undefined;
if(walletAccount)log("warn","Bridge relay transaction mode enabled",{relayer:walletAccount.address,destinationChainId:destinationChainId.toString(),transactionRpc:new URL(destinationRpc).host});
else log("info","Collect-only mode: no relay private key is configured",{destinationChainId:destinationChainId.toString()});
log("info","Bridge relayer read RPCs are ready",{
  sourceReadRpcCount:sourceRead.healthyUrls.length,
  destinationReadRpcCount:destinationRead.healthyUrls.length
});

const endpoint=await destinationClient.readContract({
  address:destinationBridge,abi:DESTINATION_ABI,functionName:"canonicalMode"
});
const contractOrigin=await destinationClient.readContract({
  address:destinationBridge,abi:DESTINATION_ABI,functionName:"originChainId"
});
if(contractOrigin!==originChainId)throw new Error("Destination bridge originChainId does not match ORIGIN_CHAIN_ID");
const expectedCanonicalDestination=destinationChainId===originChainId;
if(endpoint!==expectedCanonicalDestination)throw new Error("Destination bridge canonicalMode does not match configured route direction");
const route=await destinationClient.readContract({
  address:destinationBridge,abi:DESTINATION_ABI,functionName:"routes",args:[sourceChainId]
});
if(!route[3])throw new Error("Destination bridge route is not enabled");
if(getAddress(route[0])!==sourceBridge)throw new Error("Destination bridge route peer does not match SOURCE_BRIDGE_ADDRESS");
log("info","Both bridge endpoints have matching enabled peer routes",{
  sourceMaxTransfer:sourceRoute[1].toString(),
  sourceDailyLimit:sourceRoute[2].toString(),
  destinationMaxTransfer:route[1].toString(),
  destinationDailyLimit:route[2].toString()
});
const signatureThreshold=Number(await destinationClient.readContract({
  address:destinationBridge,abi:DESTINATION_ABI,functionName:"signatureThreshold"
}));
if(signatureThreshold<3)throw new Error("Destination bridge signature threshold is below 3");

await mkdir(dirname(statePath),{recursive:true});
try{
  relayerLockHandle=await open(relayerLockPath,"wx",0o600);
  await relayerLockHandle.writeFile(JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));
  await relayerLockHandle.sync();
}catch(error){
  if(relayerLockHandle){
    await relayerLockHandle.close().catch(()=>undefined);
    await unlink(relayerLockPath).catch(()=>undefined);
  }
  if(error?.code==="EEXIST")throw new Error("Another bridge relayer owns this state file; verify the lock PID before removing a stale lock: "+relayerLockPath);
  throw error;
}

function isRecord(value){
  return value!==null&&typeof value==="object"&&!Array.isArray(value);
}
function decimalString(value,name,{allowZero=true}={}){
  if(typeof value!=="string"||! /^(0|[1-9]\\d*)$/.test(value))throw new Error(name+" must be a canonical unsigned integer string");
  const parsed=BigInt(value);
  if(!allowZero&&parsed===0n)throw new Error(name+" must be greater than zero");
  return parsed;
}
function bridgeNonceKey(message){
  return [
    message.sourceChainId,
    message.destinationChainId,
    String(message.sourceBridge).toLowerCase(),
    String(message.destinationBridge).toLowerCase(),
    message.nonce
  ].join(":");
}
function validateState(raw){
  if(!isRecord(raw))throw new Error("Relayer state must be a JSON object");
  if(raw.version!==undefined&&raw.version!==1)throw new Error("Unsupported relayer state version");
  const cursorText=raw.lastScannedBlock;
  if(typeof cursorText!=="string"||! /^-?(0|[1-9]\\d*)$/.test(cursorText)) {
    throw new Error("Relayer state has an invalid lastScannedBlock");
  }
  const cursor=BigInt(cursorText);
  if(cursor<startBlock-1n)throw new Error("Relayer state cursor is before configured START_BLOCK");
  if(cursor< -1n)throw new Error("Relayer state cursor cannot be below -1");
  if(!isRecord(raw.messages))throw new Error("Relayer state messages must be an object");
  const messages={};
  const seenNonceOwners=new Map();
  const knownStatuses=new Set(["finalized","submitted","reverted","relayed"]);
  for(const [rawId,item] of Object.entries(raw.messages)){
    const id=bytes32(rawId,"Stored message ID");
    if(id!==rawId)throw new Error("Stored message IDs must be lowercase bytes32 keys");
    if(!isRecord(item)||!isRecord(item.message))throw new Error("Stored message "+id+" has an invalid record");
    if(!knownStatuses.has(item.status))throw new Error("Stored message "+id+" has an unsupported status");
    const message=item.message;
    if(message.action!==1&&message.action!==2)throw new Error("Stored message "+id+" has an invalid action");
    const messageOrigin=decimalString(message.originChainId,"originChainId",{allowZero:false});
    const messageSource=decimalString(message.sourceChainId,"sourceChainId",{allowZero:false});
    const messageDestination=decimalString(message.destinationChainId,"destinationChainId",{allowZero:false});
    decimalString(message.amount,"amount",{allowZero:false});
    decimalString(message.nonce,"nonce",{allowZero:false});
    decimalString(message.validUntil,"validUntil",{allowZero:false});
    if(messageOrigin!==originChainId||messageSource!==sourceChainId||messageDestination!==destinationChainId) {
      throw new Error("Stored message "+id+" does not match configured chain IDs");
    }
    if(message.action===1&&originChainId!==sourceChainId)throw new Error("Stored LOCK_AND_MINT message has an invalid origin");
    if(message.action===2&&originChainId!==destinationChainId)throw new Error("Stored BURN_AND_RELEASE message has an invalid origin");
    if(validAddress(message.sourceBridge,"Stored source bridge")!==sourceBridge||
      validAddress(message.destinationBridge,"Stored destination bridge")!==destinationBridge) {
      throw new Error("Stored message "+id+" does not match configured bridge endpoints");
    }
    validAddress(message.sender,"Stored sender");
    validAddress(message.recipient,"Stored recipient");
    decimalString(item.sourceBlockNumber,"sourceBlockNumber");
    bytes32(item.sourceBlockHash,"Stored source block hash");
    bytes32(item.sourceTransactionHash,"Stored source transaction hash");
    const nonceKey=bridgeNonceKey(message);
    const previousMessage=seenNonceOwners.get(nonceKey);
    if(previousMessage&&previousMessage!==id) {
      throw new Error("Stored messages "+previousMessage+" and "+id+" reuse the same source/destination nonce");
    }
    seenNonceOwners.set(nonceKey,id);
    if(!Array.isArray(item.approvals)||item.approvals.length>10) {
      throw new Error("Stored message "+id+" has an invalid approvals array");
    }
    const seen=new Set();
    const approvals=[];
    for(const approval of item.approvals){
      if(!isRecord(approval))throw new Error("Stored message "+id+" contains an invalid approval");
      const validator=validAddress(approval.validator,"Stored approval validator");
      const key=validator.toLowerCase();
      if(seen.has(key))throw new Error("Stored message "+id+" contains duplicate validator approvals");
      seen.add(key);
      if(typeof approval.signature!=="string"||! /^0x[0-9a-fA-F]{130}$/.test(approval.signature)) {
        throw new Error("Stored message "+id+" contains a malformed validator signature");
      }
      bytes32(approval.digest,"Stored approval digest");
      approvals.push({validator,signature:approval.signature,digest:approval.digest.toLowerCase()});
    }
    if(item.status==="submitted"||item.status==="reverted"){
      bytes32(item.destinationTransactionHash,"Stored destination transaction hash");
    }else if(item.destinationTransactionHash!==undefined&&item.destinationTransactionHash!==null){
      bytes32(item.destinationTransactionHash,"Stored destination transaction hash");
    }
    messages[id]={...item,message:{...message},approvals};
  }
  return {version:1,lastScannedBlock:cursor.toString(),messages};
}
let state={
  version:1,
  lastScannedBlock:(startBlock-1n).toString(),
  messages:{}
};
try{
  const raw=await readFile(statePath,"utf8");
  state=validateState(JSON.parse(raw));
}catch(error){
  if(error?.code!=="ENOENT"){
    await relayerLockHandle.close();
    await unlink(relayerLockPath).catch(()=>undefined);
    throw new Error("Unable to load valid relayer state; refusing to scan or relay: "+String(error));
  }
}
const nonceOwners=new Map(
  Object.entries(state.messages).map(([id,item])=>[bridgeNonceKey(item.message),id])
);
let saving=Promise.resolve();
const messageLocks=new Map();
let walletTransactionQueue=Promise.resolve();
async function withWalletTransactionLock(operation){
  const previous=walletTransactionQueue;
  let release;
  walletTransactionQueue=new Promise(resolve=>{release=resolve;});
  await previous;
  try{return await operation();}
  finally{release();}
}
async function withMessageLock(messageId,operation){
  const previous=messageLocks.get(messageId)??Promise.resolve();
  let release;
  const current=new Promise(resolve=>{release=resolve;});
  messageLocks.set(messageId,current);
  await previous;
  try{
    return await operation();
  }finally{
    release();
    if(messageLocks.get(messageId)===current)messageLocks.delete(messageId);
  }
}


async function saveState(){
  state.version=1;
  const snapshot=JSON.stringify(state,null,2);
  saving=saving.catch(()=>undefined).then(async()=>{
    await mkdir(dirname(statePath),{recursive:true});
    const temporary=statePath+".tmp";
    await writeFile(temporary,snapshot,"utf8");
    await rename(temporary,statePath);
  });
  return saving;
}
function authorized(request){
  const header=request.headers.authorization||"";
  const supplied=header.startsWith("Bearer ")?header.slice(7):"";
  const a=Buffer.from(supplied);
  const b=Buffer.from(apiToken);
  return a.length===b.length&&timingSafeEqual(a,b);
}
function respond(response,status,body){
  const text=JSON.stringify(body);
  response.writeHead(status,{
    "content-type":"application/json; charset=utf-8",
    "content-length":Buffer.byteLength(text),
    "cache-control":"no-store",
    "x-content-type-options":"nosniff"
  });
  response.end(text);
}
async function readJson(request){
  const contentType=String(request.headers["content-type"]||"").split(";")[0].trim().toLowerCase();
  if(contentType!=="application/json")throw new Error("Content-Type must be application/json");
  let body="";
  for await(const chunk of request){
    body+=chunk;
    if(Buffer.byteLength(body)>65536)throw new Error("Request body exceeds 64 KiB");
  }
  if(!body)throw new Error("JSON body is required");
  const value=JSON.parse(body);
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("JSON object expected");
  return value;
}
function pendingSummary(){
  return Object.entries(state.messages).map(([id,item])=>({
    messageId:id,status:item.status,action:item.message.action,
    approvals:item.approvals?.length??0,threshold:signatureThreshold,
    validUntil:item.message.validUntil,sourceBlockNumber:item.sourceBlockNumber,
    sourceTransactionHash:item.sourceTransactionHash,destinationTransactionHash:item.destinationTransactionHash
  })).sort((a,b)=>{
    const left=BigInt(a.sourceBlockNumber??"0");
    const right=BigInt(b.sourceBlockNumber??"0");
    if(left<right)return -1;
    if(left>right)return 1;
    return a.messageId<b.messageId?-1:a.messageId>b.messageId?1:0;
  });
}

async function sourceBlockStillCanonical(item,expectedMessageId){
  const blockNumber=BigInt(item.sourceBlockNumber);
  const message=messageFromJson(item.message);
  const [block,finality,receipt,events] = await Promise.all([
    sourceClient.getBlock({blockNumber}),
    sourceFinalityMode==="finalized_tag"
      ? sourceClient.getBlock({blockTag:"finalized"})
      : sourceClient.getBlockNumber(),
    sourceClient.getTransactionReceipt({hash:item.sourceTransactionHash}),
    sourceClient.getContractEvents({
      address:sourceBridge,
      abi:SOURCE_ABI,
      eventName:"BridgeMessageSent",
      args:{messageId:expectedMessageId},
      fromBlock:blockNumber,
      toBlock:blockNumber
    })
  ]);
  if(block.hash?.toLowerCase()!==item.sourceBlockHash.toLowerCase())return {ok:false,reason:"source block hash changed"};
  if(receipt.status!=="success"||
    receipt.blockNumber!==blockNumber||
    receipt.blockHash.toLowerCase()!==item.sourceBlockHash.toLowerCase()||
    receipt.transactionHash.toLowerCase()!==item.sourceTransactionHash.toLowerCase()) {
    return {ok:false,reason:"source transaction receipt is not a successful receipt in the stored source block"};
  }
  const exactEvent=events.some(entry=>{
    const args=entry.args;
    return entry.transactionHash?.toLowerCase()===item.sourceTransactionHash.toLowerCase()&&
      entry.blockHash?.toLowerCase()===item.sourceBlockHash.toLowerCase()&&
      Number(args.action)===message.action&&
      BigInt(args.destinationChainId??0n)===message.destinationChainId&&
      getAddress(args.destinationBridge)===message.destinationBridge&&
      getAddress(args.sender)===message.sender&&
      getAddress(args.recipient)===message.recipient&&
      BigInt(args.amount??0n)===message.amount&&
      BigInt(args.nonce??0n)===message.nonce&&
      BigInt(args.validUntil??0n)===message.validUntil;
  });
  if(!exactEvent)return {ok:false,reason:"stored BridgeMessage does not match the source transaction event"};
  const canonicalRecheck=await sourceClient.getBlock({blockNumber});
  if(canonicalRecheck.hash?.toLowerCase()!==item.sourceBlockHash.toLowerCase()) {
    return {ok:false,reason:"source block hash changed during receipt/event verification"};
  }
  if(sourceFinalityMode==="finalized_tag") {
    if(finality.number===null||finality.number<blockNumber) {
      return {ok:false,reason:"source block is not covered by the RPC finalized tag"};
    }
    return {ok:true,finalityMode:sourceFinalityMode,finalizedBlockNumber:finality.number.toString()};
  }
  const head=finality;
  const confirmations=head>=blockNumber?head-blockNumber+1n:0n;
  if(confirmations<BigInt(minConfirmations))return {ok:false,reason:"source confirmations dropped below the configured threshold"};
  return {ok:true,finalityMode:sourceFinalityMode,confirmations:confirmations.toString()};
}

async function destinationReceiptStillFinal(receipt){
  if(!receipt.blockHash||receipt.blockNumber===null) {
    return {ok:false,reason:"destination receipt is missing block identity"};
  }
  const [block,finality]=await Promise.all([
    destinationClient.getBlock({blockNumber:receipt.blockNumber}),
    destinationFinalityMode==="finalized_tag"
      ? destinationClient.getBlock({blockTag:"finalized"})
      : destinationClient.getBlockNumber()
  ]);
  if(block.hash?.toLowerCase()!==receipt.blockHash.toLowerCase()) {
    return {ok:false,reason:"destination receipt block hash is no longer canonical"};
  }
  const canonicalRecheck=await destinationClient.getBlock({blockNumber:receipt.blockNumber});
  if(canonicalRecheck.hash?.toLowerCase()!==receipt.blockHash.toLowerCase()) {
    return {ok:false,reason:"destination receipt block changed during confirmation verification"};
  }
  if(destinationFinalityMode==="finalized_tag") {
    if(finality.number===null||finality.number<receipt.blockNumber) {
      return {
        ok:false,
        reason:"destination receipt block is not covered by the RPC finalized tag",
        finalizedBlockNumber:finality.number?.toString()
      };
    }
    return {
      ok:true,
      finalityMode:destinationFinalityMode,
      finalizedBlockNumber:finality.number.toString(),
      blockNumber:receipt.blockNumber.toString()
    };
  }
  const head=finality;
  const confirmations=head>=receipt.blockNumber?head-receipt.blockNumber+1n:0n;
  if(confirmations<BigInt(minDestinationConfirmations)) {
    return {
      ok:false,
      reason:"destination receipt has not reached the configured confirmation depth",
      confirmations:confirmations.toString()
    };
  }
  return {
    ok:true,
    finalityMode:destinationFinalityMode,
    confirmations:confirmations.toString(),
    blockNumber:receipt.blockNumber.toString()
  };
}

function destinationExecutionEventMatches(receipt,messageId,message){
  let matches=0;
  let approvals=0;
  for(const entry of receipt.logs){
    if(entry.address.toLowerCase()!==destinationBridge.toLowerCase())continue;
    try{
      const decoded=decodeEventLog({abi:DESTINATION_ABI,data:entry.data,topics:entry.topics,strict:true});
      if(decoded.eventName!=="BridgeMessageExecuted")continue;
      if(decoded.args.messageId.toLowerCase()!==messageId)continue;
      if(Number(decoded.args.action)!==message.action)continue;
      if(BigInt(decoded.args.sourceChainId)!==message.sourceChainId)continue;
      if(getAddress(decoded.args.recipient)!==message.recipient)continue;
      if(BigInt(decoded.args.amount)!==message.amount)continue;
      const count=Number(decoded.args.approvals);
      if(!Number.isSafeInteger(count)||count<signatureThreshold||count>10)continue;
      matches++;
      approvals=count;
    }catch{
      // Ignore unrelated logs; only the exact bridge execution event is authoritative.
    }
  }
  return {confirmed:matches===1,matches,approvals};
}
async function confirmedDestinationExecution(receipt,messageId,message){
  const event=destinationExecutionEventMatches(receipt,messageId,message);
  if(!event.confirmed)return {ok:false,reason:"successful receipt does not contain exactly one matching BridgeMessageExecuted event",eventMatches:event.matches};
  const processed=await destinationProcessedStatus(messageId);
  if(processed.status!=="confirmed")return {ok:false,reason:"Bridge execution event is not reflected in the configured safe destination state",processedStatus:processed.status,safeBlockNumber:processed.safeBlockNumber};
  return {ok:true,event,processed};
}
async function submitJournaledRelayTransaction(action,message,signatures,item){
  if(!walletClient)throw new Error("Relay transaction key is not configured");
  return withWalletTransactionLock(async()=>{
    const account=walletClient.account;
    if(!account)throw new Error("Relay wallet has no configured account");
    const data=encodeFunctionData({abi:DESTINATION_ABI,functionName:action,args:[message,signatures]});
    const request=await walletClient.prepareTransactionRequest({
      account,
      chain:destinationChain,
      to:destinationBridge,
      data,
      value:0n
    });
    const serializedTransaction=await walletClient.signTransaction({...request,account,chain:destinationChain});
    const expectedHash=keccak256(serializedTransaction);
    item.status="submitted";
    item.destinationTransactionHash=expectedHash;
    item.submittedAt=new Date().toISOString();
    item.lastRelayError=null;
    await saveState();
    const broadcastHash=await destinationWriteClient.sendRawTransaction({serializedTransaction});
    if(broadcastHash.toLowerCase()!==expectedHash.toLowerCase()){
      throw new Error("Destination RPC returned a transaction hash different from the pre-journaled signed transaction");
    }
    return expectedHash;
  });
}
async function destinationProcessedStatus(messageId){
  const [latestProcessed,finality]=await Promise.all([
    destinationClient.readContract({
      address:destinationBridge,abi:DESTINATION_ABI,functionName:"processedMessages",args:[messageId]
    }),
    destinationFinalityMode==="finalized_tag"
      ? destinationClient.getBlock({blockTag:"finalized"})
      : destinationClient.getBlockNumber()
  ]);
  let safeBlockNumber;
  if(destinationFinalityMode==="finalized_tag") {
    if(finality.number===null)throw new Error("Destination RPC returned no finalized block number");
    safeBlockNumber=finality.number;
  } else {
    const head=finality;
    if(head<BigInt(minDestinationConfirmations-1)) {
      return {status:latestProcessed?"pending":"not-processed",latestProcessed,safeBlockNumber:null};
    }
    safeBlockNumber=head-BigInt(minDestinationConfirmations)+1n;
  }
  const [safeBlock,safeProcessed]=await Promise.all([
    destinationClient.getBlock({blockNumber:safeBlockNumber}),
    destinationClient.readContract({
      address:destinationBridge,abi:DESTINATION_ABI,functionName:"processedMessages",
      args:[messageId],blockNumber:safeBlockNumber
    })
  ]);
  if(safeBlock.number!==safeBlockNumber||!safeBlock.hash) {
    throw new Error("Destination RPC did not return the expected safe block identity");
  }
  const safeBlockRecheck=await destinationClient.getBlock({blockNumber:safeBlockNumber});
  if(safeBlockRecheck.hash?.toLowerCase()!==safeBlock.hash.toLowerCase()) {
    throw new Error("Destination safe block changed while verifying processed message state");
  }
  if(safeProcessed) return {
    status:"confirmed",
    latestProcessed,
    finalityMode:destinationFinalityMode,
    safeBlockNumber:safeBlockNumber.toString(),
    safeBlockHash:safeBlock.hash
  };
  return {
    status:latestProcessed?"pending":"not-processed",
    latestProcessed,
    finalityMode:destinationFinalityMode,
    safeBlockNumber:safeBlockNumber.toString(),
    safeBlockHash:safeBlock.hash
  };
}

async function processFinalizedEvents(){
  let safeHead;
  if(sourceFinalityMode==="finalized_tag") {
    const finalizedBlock=await sourceClient.getBlock({blockTag:"finalized"});
    if(finalizedBlock.number===null)throw new Error("Source RPC returned no block number for the finalized tag");
    safeHead=finalizedBlock.number;
  } else {
    const head=await sourceClient.getBlockNumber();
    if(head<BigInt(minConfirmations-1))return;
    safeHead=head-BigInt(minConfirmations)+1n;
  }
  let cursor=BigInt(state.lastScannedBlock);
  while(cursor<safeHead){
    const fromBlock=cursor+1n;
    const toBlock=fromBlock+999n<safeHead?fromBlock+999n:safeHead;
    const logs=await sourceClient.getContractEvents({
      address:sourceBridge,abi:SOURCE_ABI,eventName:"BridgeMessageSent",
      fromBlock,toBlock
    });
    for(const entry of logs){
      try{
        const args=entry.args;
        const id=bytes32(args.messageId,"Bridge message ID");
        const action=Number(args.action);
        const eventDestination=BigInt(args.destinationChainId);
        if(eventDestination!==destinationChainId)continue;
        if(getAddress(args.destinationBridge)!==destinationBridge)continue;
        if(action!==1&&action!==2)continue;
        if((action===1&&originChainId!==sourceChainId)||(action===2&&originChainId!==destinationChainId)){
          throw new Error("Bridge event action does not match the configured origin and route direction");
        }
        const message={
          action,
          originChainId,
          sourceChainId,
          destinationChainId,
          sourceBridge,
          destinationBridge,
          sender:getAddress(args.sender),
          recipient:getAddress(args.recipient),
          amount:BigInt(args.amount),
          nonce:BigInt(args.nonce),
          validUntil:BigInt(args.validUntil)
        };
        if(message.amount===0n||message.nonce===0n)throw new Error("Zero amount or nonce");
        const now=BigInt(Math.floor(Date.now()/1000));
        if(message.validUntil<now) {
          log("warn","Source bridge message already expired",{messageId:id,validUntil:message.validUntil.toString()});
          continue;
        }
        const localId=await destinationClient.readContract({
          address:destinationBridge,abi:DESTINATION_ABI,functionName:"messageId",args:[message]
        });
        if(localId.toLowerCase()!==id)throw new Error("Source event message ID does not match the destination contract's canonical message ID");
        const sourceBlockHash=entry.blockHash;
        const sourceBlockNumber=entry.blockNumber;
        const sourceTransactionHash=entry.transactionHash;
        if(!sourceBlockHash||sourceBlockNumber===null||!sourceTransactionHash) {
          throw new Error("Source event is missing its transaction or block identity");
        }
        bytes32(sourceTransactionHash,"Source event transaction hash");
        const canonical=await sourceClient.getBlock({blockNumber:sourceBlockNumber});
        if(canonical.hash?.toLowerCase()!==sourceBlockHash.toLowerCase())throw new Error("Source event block is not canonical at observation time");
        const nonceKey=bridgeNonceKey(messageToJson(message));
        const nonceOwner=nonceOwners.get(nonceKey);
        if(nonceOwner&&nonceOwner!==id) {
          throw new Error("Source emitted two different Bridge messages with the same route nonce");
        }
        if(!state.messages[id]){
          state.messages[id]={
            message:messageToJson(message),
            status:"finalized",
            approvals:[],
            sourceBlockNumber:sourceBlockNumber.toString(),
            sourceBlockHash,
            sourceTransactionHash,
            observedAt:new Date().toISOString()
          };
          nonceOwners.set(nonceKey,id);
          log("info","Finalized BridgeMessageSent event queued",{messageId:id,action,amount:message.amount.toString(),sourceBlockNumber:sourceBlockNumber.toString()});
        }
      }catch(error){
        log("error","Unable to enqueue source bridge event; scan cursor will not advance",{
          transactionHash:entry.transactionHash,
          blockNumber:entry.blockNumber?.toString(),
          error:String(error)
        });
        throw new Error(
          "Bridge event ingestion failed at block "+String(entry.blockNumber)+
          " transaction "+String(entry.transactionHash)+": "+String(error)
        );
      }
    }
    cursor=toBlock;
    state.lastScannedBlock=cursor.toString();
    await saveState();
  }
}

async function acceptApproval(body){
  const id=bytes32(body.messageId,"messageId");
  return withMessageLock(id,()=>acceptApprovalUnlocked(body));
}
async function acceptApprovalUnlocked(body){
  const id=bytes32(body.messageId,"messageId");
  const item=state.messages[id];
  if(!item||item.status!=="finalized")throw new Error("Unknown or non-finalized message");
  const sourceStatus=await sourceBlockStillCanonical(item,id);
  if(!sourceStatus.ok)throw new Error("Source finality check failed: "+sourceStatus.reason);
  const message=messageFromJson(item.message);
  if(BigInt(Math.floor(Date.now()/1000))>message.validUntil)throw new Error("Bridge message has expired");
  const validator=validAddress(body.validator,"validator");
  if(typeof body.signature!=="string"||!/^0x[0-9a-fA-F]{130}$/.test(body.signature))throw new Error("signature must be a 65-byte ECDSA signature");
  const enabled=await destinationClient.readContract({
    address:destinationBridge,abi:DESTINATION_ABI,functionName:"validators",args:[validator]
  });
  if(!enabled)throw new Error("Signer is not an enabled destination validator");
  const digest=await destinationClient.readContract({
    address:destinationBridge,abi:DESTINATION_ABI,functionName:"bridgeMessageDigest",args:[message]
  });
  const recovered=getAddress(await recoverAddress({hash:digest,signature:body.signature}));
  if(recovered!==validator)throw new Error("Signature does not recover the declared validator");
  const approvals=item.approvals??[];
  const existing=approvals.find(entry=>getAddress(entry.validator)===validator);
  if(existing){
    if(existing.signature.toLowerCase()===body.signature.toLowerCase())return {messageId:id,approvals:approvals.length,threshold:signatureThreshold,idempotent:true};
    throw new Error("Validator has already submitted a different signature for this message");
  }
  approvals.push({validator,signature:body.signature,digest});
  item.approvals=approvals;
  await saveState();
  log("info","Validator approval accepted",{messageId:id,validator,approvals:approvals.length,threshold:signatureThreshold});
  return {messageId:id,approvals:approvals.length,threshold:signatureThreshold,idempotent:false};
}

async function requeueRevertedMessage(body){
  const id=bytes32(body.messageId,"messageId");
  return withMessageLock(id,()=>requeueRevertedMessageUnlocked(body));
}
async function requeueRevertedMessageUnlocked(body){
  const id=bytes32(body.messageId,"messageId");
  const item=state.messages[id];
  if(!item)throw new Error("Unknown bridge message");
  if(item.status!=="reverted")throw new Error("Only a reverted relay can be requeued");
  const sourceStatus=await sourceBlockStillCanonical(item,id);
  if(!sourceStatus.ok)throw new Error("Source finality check failed: "+sourceStatus.reason);
  const message=messageFromJson(item.message);
  if(BigInt(Math.floor(Date.now()/1000))>message.validUntil)throw new Error("Bridge message has expired");
  const processed=await destinationProcessedStatus(id);
  if(processed.status==="confirmed"){
    item.status="relayed";
    item.destinationTransactionHash=null;
    item.relayedAt=new Date().toISOString();
    item.destinationProcessedAtBlock=processed.safeBlockNumber;
    item.destinationProcessedAtBlockHash=processed.safeBlockHash;
    await saveState();
    return {messageId:id,status:"already-processed-on-chain",safeBlockNumber:processed.safeBlockNumber};
  }
  if(processed.status==="pending"){
    return {
      messageId:id,
      status:"reverted",
      detail:"Destination reports the message processed at its latest head, but it is not yet visible at the configured safe block; retry this operator check after more confirmations",
      safeBlockNumber:processed.safeBlockNumber
    };
  }
  item.status="finalized";
  item.destinationTransactionHash=null;
  item.requeuedAt=new Date().toISOString();
  item.lastRelayError=null;
  await saveState();
  log("warn","Operator requeued a previously reverted bridge message",{messageId:id});
  return {messageId:id,status:"finalized",requiresRelay:true};
}

async function relayMessage(body){
  const id=bytes32(body.messageId,"messageId");
  return withMessageLock(id,()=>relayMessageUnlocked(body));
}
async function relayMessageUnlocked(body){
  if(!walletClient)throw new Error("Relay transaction key is not configured; service is in collect-only mode");
  const id=bytes32(body.messageId,"messageId");
  const item=state.messages[id];
  if(!item)throw new Error("Unknown bridge message");
  if(item.status==="relayed")return {messageId:id,status:"relayed",transactionHash:item.destinationTransactionHash};
  if(item.status==="submitted"&&item.destinationTransactionHash){
    try{
      const priorReceipt=await destinationClient.getTransactionReceipt({hash:item.destinationTransactionHash});
      const finality=await destinationReceiptStillFinal(priorReceipt);
      if(!finality.ok) {
        return {
          messageId:id,
          status:"submitted",
          transactionHash:item.destinationTransactionHash,
          detail:finality.reason,
          confirmations:finality.confirmations
        };
      }
      if(priorReceipt.status==="success"){
        const execution=await confirmedDestinationExecution(priorReceipt,id,messageFromJson(item.message));
        if(!execution.ok){
          item.lastRelayError=execution.reason;
          await saveState();
          return {messageId:id,status:"submitted",transactionHash:item.destinationTransactionHash,detail:execution.reason};
        }
        item.status="relayed";
        item.relayedAt=new Date().toISOString();
        item.destinationConfirmations=finality.confirmations;
        item.destinationProcessedAtBlock=execution.processed.safeBlockNumber;
        item.destinationProcessedAtBlockHash=execution.processed.safeBlockHash;
        await saveState();
        return {messageId:id,status:"relayed",transactionHash:item.destinationTransactionHash,blockNumber:priorReceipt.blockNumber.toString(),confirmations:finality.confirmations};
      }
      item.status="reverted";
      item.lastRelayError="Previously submitted destination transaction reverted; operator review required";
      await saveState();
      return {
        messageId:id,
        status:"reverted",
        transactionHash:item.destinationTransactionHash,
        detail:"Inspect the destination revert before explicitly requeueing this message"
      };
    }catch(error){
      return {messageId:id,status:"submitted",transactionHash:item.destinationTransactionHash,detail:"Transaction receipt is not available yet; do not resubmit until its status is known"};
    }
  }
  if(item.status==="reverted")throw new Error("Destination transaction reverted; inspect it and use POST /v1/requeue before another relay attempt");
  if(item.status!=="finalized")throw new Error("Message is not ready for relay");
  const sourceStatus=await sourceBlockStillCanonical(item,id);
  if(!sourceStatus.ok)throw new Error("Source finality check failed: "+sourceStatus.reason);
  const message=messageFromJson(item.message);
  if(BigInt(Math.floor(Date.now()/1000))>message.validUntil)throw new Error("Bridge message has expired");
  const onchainId=await destinationClient.readContract({
    address:destinationBridge,abi:DESTINATION_ABI,functionName:"messageId",args:[message]
  });
  if(onchainId.toLowerCase()!==id)throw new Error("Message ID mismatch");
  const processed=await destinationProcessedStatus(id);
  if(processed.status==="confirmed"){
    item.status="relayed";
    item.destinationTransactionHash=null;
    item.destinationProcessedAtBlock=processed.safeBlockNumber;
    item.destinationProcessedAtBlockHash=processed.safeBlockHash;
    item.relayedAt=new Date().toISOString();
    await saveState();
    return {messageId:id,status:"already-processed-on-chain",safeBlockNumber:processed.safeBlockNumber};
  }
  if(processed.status==="pending"){
    return {
      messageId:id,
      status:"awaiting-destination-finality",
      detail:"The destination reports this message processed at its latest head, but not yet at the configured safe block",
      safeBlockNumber:processed.safeBlockNumber
    };
  }
  const route=await destinationClient.readContract({
    address:destinationBridge,abi:DESTINATION_ABI,functionName:"routes",args:[sourceChainId]
  });
  if(!route[3]||getAddress(route[0])!==sourceBridge)throw new Error("Destination route is no longer enabled for this source peer");
  const digest=await destinationClient.readContract({
    address:destinationBridge,abi:DESTINATION_ABI,functionName:"bridgeMessageDigest",args:[message]
  });
  const approvals=[...(item.approvals??[])].sort((a,b)=>{
    const left=BigInt(validAddress(a.validator,"validator"));
    const right=BigInt(validAddress(b.validator,"validator"));
    return left<right?-1:left>right?1:0;
  });
  if(approvals.length<signatureThreshold)throw new Error("Insufficient validator approvals");
  const seen=new Set();
  const signatures=[];
  for(const entry of approvals){
    const validator=validAddress(entry.validator,"validator");
    const key=validator.toLowerCase();
    if(seen.has(key))throw new Error("Duplicate validator signatures");
    seen.add(key);
    const enabled=await destinationClient.readContract({
      address:destinationBridge,abi:DESTINATION_ABI,functionName:"validators",args:[validator]
    });
    if(!enabled)throw new Error("A validator is no longer enabled");
    if(entry.digest.toLowerCase()!==digest.toLowerCase())throw new Error("Stored approval digest does not match this message");
    const recovered=getAddress(await recoverAddress({hash:digest,signature:entry.signature}));
    if(recovered!==validator)throw new Error("Stored approval signature mismatch");
    signatures.push(entry.signature);
  }
  const action=message.action===1?"completeLock":"completeBurn";
  const hash=await submitJournaledRelayTransaction(action,message,signatures,item);
  const receipt=destinationFinalityMode==="confirmations"
    ? await destinationClient.waitForTransactionReceipt({hash,confirmations:minDestinationConfirmations})
    : await destinationClient.waitForTransactionReceipt({hash});
  const destinationFinality=await destinationReceiptStillFinal(receipt);
  if(!destinationFinality.ok) {
    item.status="submitted";
    item.destinationTransactionHash=hash;
    item.lastRelayError=destinationFinality.reason;
    await saveState();
    return {
      messageId:id,
      status:"submitted",
      transactionHash:hash,
      detail:destinationFinality.reason,
      confirmations:destinationFinality.confirmations
    };
  }
  if(receipt.status!=="success"){
    item.status="reverted";
    item.destinationTransactionHash=hash;
    item.lastRelayError="Destination transaction reverted; operator review required";
    item.revertedAt=new Date().toISOString();
    await saveState();
    throw new Error("Destination relay transaction reverted and was quarantined: "+hash);
  }
  const execution=await confirmedDestinationExecution(receipt,id,message);
  if(!execution.ok){
    item.status="submitted";
    item.destinationTransactionHash=hash;
    item.lastRelayError=execution.reason;
    await saveState();
    return {messageId:id,status:"submitted",transactionHash:hash,detail:execution.reason};
  }
  item.status="relayed";
  item.destinationTransactionHash=hash;
  item.relayedAt=new Date().toISOString();
  item.destinationConfirmations=destinationFinality.confirmations;
  item.destinationProcessedAtBlock=execution.processed.safeBlockNumber;
  item.destinationProcessedAtBlockHash=execution.processed.safeBlockHash;
  item.lastRelayError=null;
  await saveState();
  log("info","Bridge message relayed",{messageId:id,destinationTransactionHash:hash,blockNumber:receipt.blockNumber.toString(),destinationConfirmations:destinationFinality.confirmations});
  return {messageId:id,status:"relayed",transactionHash:hash,blockNumber:receipt.blockNumber.toString(),confirmations:destinationFinality.confirmations};
}

const relayerWalletLockDirectory=resolve(process.env.RELAYER_WALLET_LOCK_DIR?.trim()||dirname(statePath));
const relayerWalletLockPath=walletAccount
  ? resolve(relayerWalletLockDirectory,"toman-relayer-wallet-"+destinationChainId+"-"+walletAccount.address.toLowerCase()+".lock")
  : null;
let relayerWalletLockHandle;
if(relayerWalletLockPath){
  try{
    await mkdir(relayerWalletLockDirectory,{recursive:true});
    relayerWalletLockHandle=await open(relayerWalletLockPath,"wx",0o600);
    await relayerWalletLockHandle.writeFile(JSON.stringify({
      pid:process.pid,
      startedAt:new Date().toISOString(),
      chainId:destinationChainId.toString(),
      account:walletAccount.address
    }));
    await relayerWalletLockHandle.sync();
  }catch(error){
    if(relayerWalletLockHandle){
      await relayerWalletLockHandle.close().catch(()=>undefined);
      await unlink(relayerWalletLockPath).catch(()=>undefined);
    }
    await relayerLockHandle.close().catch(()=>undefined);
    await unlink(relayerLockPath).catch(()=>undefined);
    if(error?.code==="EEXIST")throw new Error("Another local relayer is using this destination-chain wallet. Configure all route instances with the same RELAYER_WALLET_LOCK_DIR; verify the lock PID before removing a stale lock.");
    throw error;
  }
}
const server=http.createServer(async(request,response)=>{
  try{
    const url=new URL(request.url||"/","http://localhost");
    if(request.method==="GET"&&url.pathname==="/health"){
      respond(response,200,{ok:true,sourceChainId:sourceChainId.toString(),destinationChainId:destinationChainId.toString(),sourceFinalityMode,destinationFinalityMode,minDestinationConfirmations,cursor:state.lastScannedBlock,relayEnabled:Boolean(walletClient)});
      return;
    }
    if(!authorized(request)){respond(response,401,{error:"Unauthorized"});return;}
    if(request.method==="GET"&&url.pathname==="/v1/pending"){
      respond(response,200,{messages:pendingSummary(),threshold:signatureThreshold});
      return;
    }
    if(request.method==="POST"&&url.pathname==="/v1/approvals"){
      const body=await readJson(request);
      respond(response,200,await acceptApproval(body));
      return;
    }
    if(request.method==="POST"&&url.pathname==="/v1/relay"){
      const body=await readJson(request);
      respond(response,200,await relayMessage(body));
      return;
    }
    if(request.method==="POST"&&url.pathname==="/v1/requeue"){
      const body=await readJson(request);
      respond(response,200,await requeueRevertedMessage(body));
      return;
    }
    respond(response,404,{error:"Not found"});
  }catch(error){
    const message=String(error?.message||error);
    const status=message.includes("Unknown")?404:message.includes("Unauthorized")?401:400;
    log("error","HTTP request failed",{method:request.method,url:request.url,error:message});
    if(!response.headersSent)respond(response,status,{error:message});
    else response.destroy();
  }
});
server.headersTimeout=10000;
server.requestTimeout=15000;
server.keepAliveTimeout=5000;
server.maxHeadersCount=32;
let stopping=false;
process.on("SIGINT",()=>{stopping=true;log("info","SIGINT received");if(server.listening)server.close();});
process.on("SIGTERM",()=>{stopping=true;log("info","SIGTERM received");if(server.listening)server.close();});
const once=process.argv.includes("--once");
try{
  if(!once){
    await new Promise((resolve,reject)=>{
      const onError=error=>{server.off("listening",onListening);reject(error);};
      const onListening=()=>{
        server.off("error",onError);
        log("info","Bridge relayer API listening",{bindAddress,port});
        resolve();
      };
      server.once("error",onError);
      server.once("listening",onListening);
      server.listen(port,bindAddress);
    });
  }
  do{
    try{await processFinalizedEvents();}
    catch(error){log("error","Source event scan failed",{error:String(error)});}
    if(once||stopping)break;
    await new Promise(resolve=>setTimeout(resolve,pollInterval));
  }while(!stopping);
}finally{
  if(server.listening)await new Promise(resolve=>server.close(resolve));
  await saving.catch(()=>undefined);
  if(relayerWalletLockHandle){
    await relayerWalletLockHandle.close();
    await unlink(relayerWalletLockPath).catch(error=>log("error","Unable to remove bridge relayer wallet lock",{lockPath:relayerWalletLockPath,error:String(error)}));
  }
  await relayerLockHandle.close();
  await unlink(relayerLockPath).catch(error=>log("error","Unable to remove bridge relayer state lock",{lockPath:relayerLockPath,error:String(error)}));
}
log("info","Bridge relayer stopped");
