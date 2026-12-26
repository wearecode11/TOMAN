import {
  getAddress,
  isAddress,
  hashTypedData,
  recoverAddress,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  type Account
} from "viem";

const bridgeAbi = parseAbi([
  "function canonicalMode() view returns (bool)",
  "function originChainId() view returns (uint256)",
  "function asset() view returns (address)",
  "function signatureThreshold() view returns (uint8)",
  "function validators(address) view returns (bool)",
  "function bridgeMessageDigest((uint8 action,uint256 originChainId,uint256 sourceChainId,uint256 destinationChainId,address sourceBridge,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil) message) view returns (bytes32)",
  "function messageId((uint8 action,uint256 originChainId,uint256 sourceChainId,uint256 destinationChainId,address sourceBridge,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil) message) view returns (bytes32)",
  "function processedMessages(bytes32 messageId) view returns (bool)",
  "function completeLock((uint8 action,uint256 originChainId,uint256 sourceChainId,uint256 destinationChainId,address sourceBridge,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil) message,bytes[] signatures)",
  "function completeBurn((uint8 action,uint256 originChainId,uint256 sourceChainId,uint256 destinationChainId,address sourceBridge,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil) message,bytes[] signatures)",
  "function lockTo(uint256 destinationChainId,address recipient,uint256 amount) returns (bytes32 messageId)",
  "function burnToOrigin(address recipient,uint256 amount) returns (bytes32 messageId)",
  "function routes(uint256 chainId) view returns (address peer,uint128 maxTransfer,uint128 dailyLimit,bool enabled)",
  "function spentPerDay(uint256 chainId,uint256 day) view returns (uint256 amount)",
  "function outboundNonce(uint256 chainId) view returns (uint256)",
  "event BridgeMessageSent(bytes32 indexed messageId,uint8 indexed action,uint256 indexed destinationChainId,address destinationBridge,address sender,address recipient,uint256 amount,uint256 nonce,uint64 validUntil)",
  "event BridgeMessageExecuted(bytes32 indexed messageId,uint8 indexed action,uint256 indexed sourceChainId,address recipient,uint256 amount,uint8 approvals)"
]);

export interface BridgeMessage {
  action: 1 | 2;
  originChainId: bigint;
  sourceChainId: bigint;
  destinationChainId: bigint;
  sourceBridge: Address;
  destinationBridge: Address;
  sender: Address;
  recipient: Address;
  amount: bigint;
  nonce: bigint;
  validUntil: bigint;
}

export interface SignedBridgeMessage {
  validator: Address;
  signature: Hex;
  digest: Hex;
}
export interface BridgeSourceEventReference {
  transactionHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
}
export interface BridgeTypedDataPayload {
  domain: {
    name: "TOMAN Bridge";
    version: "1";
    chainId: number;
    verifyingContract: Address;
  };
  types: typeof bridgeMessageTypes;
  primaryType: "BridgeMessage";
  message: BridgeMessage;
}

export interface BridgeExternalSigner {
  address: Address;
  signTypedData(payload: BridgeTypedDataPayload): Promise<Hex>;
}

export type BridgeSourceFinalityPolicy =
  | { mode: "confirmations"; minConfirmations: number }
  | { mode: "finalized_tag" };

export interface BridgeSourceVerification {
  messageId: Hex;
  sourceBlockNumber: bigint;
  sourceBlockHash: Hex;
  sourceTransactionHash: Hex;
  finalityMode: BridgeSourceFinalityPolicy["mode"];
  confirmations?: bigint;
  finalizedBlockNumber?: bigint;
}

export interface TomanBridgeSdkConfig {
  publicClient: PublicClient;
  walletClient?: WalletClient;
  chainId: number;
  bridge: Address;
}

const bridgeMessageTypes = {
  BridgeMessage: [
    { name:"action", type:"uint8" },
    { name:"originChainId", type:"uint256" },
    { name:"sourceChainId", type:"uint256" },
    { name:"destinationChainId", type:"uint256" },
    { name:"sourceBridge", type:"address" },
    { name:"destinationBridge", type:"address" },
    { name:"sender", type:"address" },
    { name:"recipient", type:"address" },
    { name:"amount", type:"uint256" },
    { name:"nonce", type:"uint256" },
    { name:"validUntil", type:"uint64" }
  ]
} as const;

function address(value: string, label: string): Address {
  if (!isAddress(value)) throw new Error(label + " is not a valid EVM address");
  return getAddress(value);
}

function bytes32(value: Hex): void {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error("Expected bytes32");
}

export class TomanBridgeSdk {
  readonly config: TomanBridgeSdkConfig;
  readonly bridge: Address;

  constructor(config: TomanBridgeSdkConfig) {
    if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) throw new Error("Invalid chain ID");
    this.config=config;
    this.bridge=address(config.bridge,"Bridge endpoint");
  }

  private account(): Account {
    const account=this.config.walletClient?.account;
    if (!account) throw new Error("A connected WalletClient account is required for this operation");
    return account;
  }

  private async assertChain(): Promise<void> {
    if (this.config.walletClient?.chain && this.config.walletClient.chain.id !== this.config.chainId) {
      throw new Error("WalletClient is configured for the wrong chain");
    }
    if (this.config.publicClient.chain && this.config.publicClient.chain.id !== this.config.chainId) {
      throw new Error("PublicClient is configured for the wrong chain");
    }
    const actualPublicChainId=await this.config.publicClient.getChainId();
    if(actualPublicChainId!==this.config.chainId) {
      throw new Error("PublicClient RPC returned chain ID "+actualPublicChainId+" instead of "+this.config.chainId);
    }
    if(this.config.walletClient) {
      const actualWalletChainId=await this.config.walletClient.getChainId();
      if(actualWalletChainId!==this.config.chainId) {
        throw new Error("WalletClient RPC returned chain ID "+actualWalletChainId+" instead of "+this.config.chainId);
      }
    }
  }

  async readEndpoint(): Promise<{
    canonicalMode: boolean;
    originChainId: bigint;
    asset: Address;
    signatureThreshold: number;
  }> {
    await this.assertChain();
    const [canonicalMode,originChainId,asset,signatureThreshold]=await Promise.all([
      this.config.publicClient.readContract({address:this.bridge,abi:bridgeAbi,functionName:"canonicalMode"}),
      this.config.publicClient.readContract({address:this.bridge,abi:bridgeAbi,functionName:"originChainId"}),
      this.config.publicClient.readContract({address:this.bridge,abi:bridgeAbi,functionName:"asset"}),
      this.config.publicClient.readContract({address:this.bridge,abi:bridgeAbi,functionName:"signatureThreshold"})
    ]);
    return {canonicalMode,originChainId,asset:getAddress(asset),signatureThreshold:Number(signatureThreshold)};
  }

  async readRoute(chainId: bigint): Promise<{peer:Address;maxTransfer:bigint;dailyLimit:bigint;enabled:boolean}> {
    await this.assertChain();
    const result=await this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"routes",args:[chainId]
    });
    return {peer:getAddress(result[0]),maxTransfer:result[1],dailyLimit:result[2],enabled:result[3]};
  }

  async readOutboundNonce(destinationChainId: bigint): Promise<bigint> {
    await this.assertChain();
    return this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"outboundNonce",args:[destinationChainId]
    });
  }

  private async assertRouteCapacity(
    remoteChainId: bigint,
    amount: bigint,
    expectedPeer?: Address
  ): Promise<void> {
    const route=await this.readRoute(remoteChainId);
    if(!route.enabled||route.peer==="0x0000000000000000000000000000000000000000") {
      throw new Error("Bridge route is not enabled for chain "+remoteChainId.toString());
    }
    if(expectedPeer&&route.peer!==address(expectedPeer,"Expected route peer")) {
      throw new Error("Bridge route peer does not match the message's source endpoint");
    }
    if(amount>route.maxTransfer) {
      throw new Error("Transfer amount exceeds the configured per-transfer route cap");
    }
    const block=await this.config.publicClient.getBlock({blockTag:"latest"});
    const day=block.timestamp/86400n;
    const spent=await this.config.publicClient.readContract({
      address:this.bridge,
      abi:bridgeAbi,
      functionName:"spentPerDay",
      args:[remoteChainId,day]
    });
    const remaining=spent>=route.dailyLimit?0n:route.dailyLimit-spent;
    if(amount>remaining) {
      throw new Error("Transfer amount exceeds the remaining daily route capacity");
    }
  }

  async readMessageId(message: BridgeMessage): Promise<Hex> {
    await this.assertChain();
    this.validateMessageShape(message);
    return this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"messageId",args:[message]
    });
  }

  /// @notice Independently reconcile a BridgeMessage with its source-chain receipt/event and finality policy.
  /// @dev This is an RPC-backed verification helper, not a light client or cryptographic consensus proof.
  async verifySourceMessage(
    message: BridgeMessage,
    sourceClient: PublicClient,
    eventReference: BridgeSourceEventReference,
    finalityPolicy: BridgeSourceFinalityPolicy
  ): Promise<BridgeSourceVerification> {
    await this.assertChain();
    this.validateMessageShape(message);
    bytes32(eventReference.transactionHash);
    bytes32(eventReference.blockHash);
    if(eventReference.blockNumber<0n) throw new Error("Source block number cannot be negative");
    if(message.destinationChainId!==BigInt(this.config.chainId)) {
      throw new Error("Message destination chain ID does not match this validator endpoint");
    }
    if(address(message.destinationBridge,"Destination bridge")!==this.bridge) {
      throw new Error("Message destination bridge does not match this SDK endpoint");
    }
    if(message.validUntil<=BigInt(Math.floor(Date.now()/1000))) {
      throw new Error("Bridge message is already expired");
    }
    if(finalityPolicy.mode==="confirmations"&&
      (!Number.isSafeInteger(finalityPolicy.minConfirmations)||finalityPolicy.minConfirmations<1||finalityPolicy.minConfirmations>100000)) {
      throw new Error("minConfirmations must be a safe integer between 1 and 100000");
    }
    if(finalityPolicy.mode!=="confirmations"&&finalityPolicy.mode!=="finalized_tag") {
      throw new Error("Unsupported source finality policy");
    }

    const actualSourceChainId=BigInt(await sourceClient.getChainId());
    if(actualSourceChainId!==message.sourceChainId) {
      throw new Error("Source RPC chain ID does not match the BridgeMessage sourceChainId");
    }
    if(sourceClient.chain&&sourceClient.chain.id!==Number(message.sourceChainId)) {
      throw new Error("Source PublicClient is configured for a different chain");
    }
    const sourceBridge=address(message.sourceBridge,"Source bridge");
    const sourceCode=await sourceClient.getBytecode({address:sourceBridge});
    if(!sourceCode||sourceCode==="0x") throw new Error("Source bridge has no deployed bytecode");

    const [sourceCanonicalMode,sourceOriginChainId,sourceRoute,destinationEndpoint,destinationRoute,sourceMessageId,destinationMessageId]=await Promise.all([
      sourceClient.readContract({address:sourceBridge,abi:bridgeAbi,functionName:"canonicalMode"}),
      sourceClient.readContract({address:sourceBridge,abi:bridgeAbi,functionName:"originChainId"}),
      sourceClient.readContract({address:sourceBridge,abi:bridgeAbi,functionName:"routes",args:[message.destinationChainId]}),
      this.readEndpoint(),
      this.readRoute(message.sourceChainId),
      sourceClient.readContract({address:sourceBridge,abi:bridgeAbi,functionName:"messageId",args:[message]}),
      this.readMessageId(message)
    ]);
    if(sourceOriginChainId!==message.originChainId||destinationEndpoint.originChainId!==message.originChainId) {
      throw new Error("BridgeMessage origin chain ID does not match both endpoints");
    }
    if(sourceCanonicalMode!==(message.sourceChainId===message.originChainId)) {
      throw new Error("Source bridge canonical mode does not match its origin-chain direction");
    }
    if(destinationEndpoint.canonicalMode!==(message.destinationChainId===message.originChainId)) {
      throw new Error("Destination bridge canonical mode does not match its origin-chain direction");
    }
    if(message.action===1&&message.sourceChainId!==message.originChainId) {
      throw new Error("LOCK_AND_MINT must originate on the canonical chain");
    }
    if(message.action===2&&(message.sourceChainId===message.originChainId||message.destinationChainId!==message.originChainId)) {
      throw new Error("BURN_AND_RELEASE must originate on a wrapped chain and target the canonical chain");
    }
    if(!sourceRoute[3]||address(sourceRoute[0],"Configured destination peer")!==address(message.destinationBridge,"Destination bridge")) {
      throw new Error("Source bridge route is not enabled for this destination endpoint");
    }
    if(!destinationRoute.enabled||destinationRoute.peer!==sourceBridge) {
      throw new Error("Destination bridge route is not enabled for this source endpoint");
    }
    if(message.amount>sourceRoute[1]||message.amount>destinationRoute.maxTransfer) {
      throw new Error("Message amount exceeds a configured endpoint transfer cap");
    }
    await this.assertRouteCapacity(message.sourceChainId,message.amount,message.sourceBridge);
    if(sourceMessageId.toLowerCase()!==destinationMessageId.toLowerCase()) {
      throw new Error("Source and destination endpoints derive different message IDs");
    }

    const [receipt,block]=await Promise.all([
      sourceClient.getTransactionReceipt({hash:eventReference.transactionHash}),
      sourceClient.getBlock({blockNumber:eventReference.blockNumber})
    ]);
    if(receipt.status!=="success") throw new Error("Source transaction did not succeed");
    if(receipt.transactionHash.toLowerCase()!==eventReference.transactionHash.toLowerCase()||
      receipt.blockNumber!==eventReference.blockNumber||
      receipt.blockHash.toLowerCase()!==eventReference.blockHash.toLowerCase()||
      block.hash?.toLowerCase()!==eventReference.blockHash.toLowerCase()) {
      throw new Error("Source transaction receipt or block hash does not match the supplied event reference");
    }

    const events=await sourceClient.getContractEvents({
      address:sourceBridge,
      abi:bridgeAbi,
      eventName:"BridgeMessageSent",
      args:{messageId:sourceMessageId},
      fromBlock:eventReference.blockNumber,
      toBlock:eventReference.blockNumber
    });
    const exactEvent=events.some(entry=>{
      const args=entry.args;
      return entry.transactionHash?.toLowerCase()===eventReference.transactionHash.toLowerCase()&&
        entry.blockHash?.toLowerCase()===eventReference.blockHash.toLowerCase()&&
        Number(args.action)===message.action&&
        BigInt(args.destinationChainId??0n)===message.destinationChainId&&
        address(args.destinationBridge,"Event destination bridge")===this.bridge&&
        address(args.sender,"Event sender")===address(message.sender,"Message sender")&&
        address(args.recipient,"Event recipient")===address(message.recipient,"Message recipient")&&
        BigInt(args.amount??0n)===message.amount&&
        BigInt(args.nonce??0n)===message.nonce&&
        BigInt(args.validUntil??0n)===message.validUntil;
    });
    if(!exactEvent) throw new Error("The referenced source transaction does not contain the exact BridgeMessageSent event");
    const canonicalRecheck=await sourceClient.getBlock({blockNumber:eventReference.blockNumber});
    if(canonicalRecheck.hash?.toLowerCase()!==eventReference.blockHash.toLowerCase()) {
      throw new Error("Source block hash changed while validating the BridgeMessageSent event");
    }

    if(finalityPolicy.mode==="finalized_tag") {
      const finalizedBlock=await sourceClient.getBlock({blockTag:"finalized"});
      if(finalizedBlock.number===null||finalizedBlock.number<eventReference.blockNumber) {
        throw new Error("Source event block is not covered by the RPC finalized tag");
      }
      const finalizedCanonicalRecheck=await sourceClient.getBlock({blockNumber:eventReference.blockNumber});
      if(finalizedCanonicalRecheck.hash?.toLowerCase()!==eventReference.blockHash.toLowerCase()) {
        throw new Error("Source block hash changed during finalized-tag verification");
      }
      return {
        messageId:sourceMessageId,
        sourceBlockNumber:eventReference.blockNumber,
        sourceBlockHash:eventReference.blockHash,
        sourceTransactionHash:eventReference.transactionHash,
        finalityMode:"finalized_tag",
        finalizedBlockNumber:finalizedBlock.number
      };
    }
    const head=await sourceClient.getBlockNumber();
    const confirmations=head>=eventReference.blockNumber?head-eventReference.blockNumber+1n:0n;
    if(confirmations<BigInt(finalityPolicy.minConfirmations)) {
      throw new Error("Source event does not meet the configured confirmation threshold");
    }
    const confirmationCanonicalRecheck=await sourceClient.getBlock({blockNumber:eventReference.blockNumber});
    if(confirmationCanonicalRecheck.hash?.toLowerCase()!==eventReference.blockHash.toLowerCase()) {
      throw new Error("Source block hash changed during confirmation-depth verification");
    }
    return {
      messageId:sourceMessageId,
      sourceBlockNumber:eventReference.blockNumber,
      sourceBlockHash:eventReference.blockHash,
      sourceTransactionHash:eventReference.transactionHash,
      finalityMode:"confirmations",
      confirmations
    };
  }

  /// @notice Sign only after the caller has supplied and verified an exact source event reference.
  async signVerifiedSourceMessage(
    message: BridgeMessage,
    sourceClient: PublicClient,
    eventReference: BridgeSourceEventReference,
    finalityPolicy: BridgeSourceFinalityPolicy
  ): Promise<{ approval: SignedBridgeMessage; verification: BridgeSourceVerification }> {
    const verification=await this.verifySourceMessage(message,sourceClient,eventReference,finalityPolicy);
    const approval=await this.signMessage(message);
    return {approval,verification};
  }

  /// @notice Verify the source event, then request EIP-712 signing from an injected KMS/HSM adapter.
  /// @dev The adapter must return a recoverable ECDSA signature over the supplied typed data.
  async signVerifiedSourceMessageWithSigner(
    message: BridgeMessage,
    sourceClient: PublicClient,
    eventReference: BridgeSourceEventReference,
    finalityPolicy: BridgeSourceFinalityPolicy,
    signer: BridgeExternalSigner
  ): Promise<{ approval: SignedBridgeMessage; verification: BridgeSourceVerification }> {
    const verification=await this.verifySourceMessage(message,sourceClient,eventReference,finalityPolicy);
    const approval=await this.signMessageWithSigner(message,signer);
    return {approval,verification};
  }

  async signMessage(message: BridgeMessage): Promise<SignedBridgeMessage> {
    const account=this.account();
    const walletClient=this.config.walletClient;
    if(!walletClient) throw new Error("WalletClient is not configured");
    return this.signMessageWithSigner(message,{
      address:account.address,
      signTypedData:payload=>walletClient.signTypedData({
        account,
        domain:payload.domain,
        types:payload.types,
        primaryType:payload.primaryType,
        message:payload.message
      })
    });
  }

  /// @notice Sign a destination-domain message using an injected external signer.
  /// @dev Suitable for a KMS/HSM adapter; the private key stays outside this SDK process.
  async signMessageWithSigner(
    message: BridgeMessage,
    signer: BridgeExternalSigner
  ): Promise<SignedBridgeMessage> {
    await this.assertChain();
    this.validateMessageShape(message);
    if(message.validUntil<=BigInt(Math.floor(Date.now()/1000))) {
      throw new Error("Bridge message is already expired");
    }
    const validator=address(signer.address,"Validator");
    const enabled=await this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"validators",args:[validator]
    });
    if(!enabled) throw new Error("External signer is not an enabled validator on this endpoint");

    const payload:BridgeTypedDataPayload={
      domain:{
        name:"TOMAN Bridge",
        version:"1",
        chainId:this.config.chainId,
        verifyingContract:this.bridge
      },
      types:bridgeMessageTypes,
      primaryType:"BridgeMessage",
      message
    };
    const localDigest=hashTypedData(payload);
    const onchainDigest=await this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"bridgeMessageDigest",args:[message]
    });
    if(localDigest.toLowerCase()!==onchainDigest.toLowerCase()) {
      throw new Error("Local EIP-712 digest does not match the destination bridge endpoint");
    }
    const signature=await signer.signTypedData(payload);
    if(typeof signature!=="string"||!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
      throw new Error("External signer must return a 65-byte recoverable ECDSA signature");
    }
    const recovered=address(await recoverAddress({hash:localDigest,signature}),"Recovered external signer");
    if(recovered!==validator) throw new Error("External signer returned a signature for a different address");
    return {validator,signature,digest:localDigest};
  }

  async completeLock(message: BridgeMessage, approvals: readonly SignedBridgeMessage[]): Promise<Hex> {
    const endpoint=await this.readEndpoint();
    if (endpoint.canonicalMode) throw new Error("completeLock must be submitted to a destination wrapped-token endpoint");
    if (message.action !== 1) throw new Error("Message action must be LOCK_AND_MINT (1)");
    this.validateMessageShape(message);
    if(message.originChainId!==endpoint.originChainId||
      message.sourceChainId!==endpoint.originChainId||
      message.destinationChainId!==BigInt(this.config.chainId)||
      address(message.destinationBridge,"Destination bridge")!==this.bridge) {
      throw new Error("LOCK_AND_MINT message does not target this wrapped endpoint from the canonical origin");
    }
    await this.assertRouteCapacity(message.sourceChainId,message.amount,message.sourceBridge);
    return this.complete("completeLock",message,approvals,endpoint.signatureThreshold);
  }

  async completeBurn(message: BridgeMessage, approvals: readonly SignedBridgeMessage[]): Promise<Hex> {
    const endpoint=await this.readEndpoint();
    if (!endpoint.canonicalMode) throw new Error("completeBurn must be submitted to the canonical TOMAN endpoint");
    if (message.action !== 2) throw new Error("Message action must be BURN_AND_RELEASE (2)");
    this.validateMessageShape(message);
    if(message.originChainId!==endpoint.originChainId||
      message.sourceChainId===endpoint.originChainId||
      message.destinationChainId!==endpoint.originChainId||
      address(message.destinationBridge,"Destination bridge")!==this.bridge) {
      throw new Error("BURN_AND_RELEASE message does not target this canonical endpoint from a wrapped chain");
    }
    await this.assertRouteCapacity(message.sourceChainId,message.amount,message.sourceBridge);
    return this.complete("completeBurn",message,approvals,endpoint.signatureThreshold);
  }

  async lockTo(destinationChainId: bigint, recipient: Address, amount: bigint): Promise<Hex> {
    const endpoint=await this.readEndpoint();
    if (!endpoint.canonicalMode) throw new Error("lockTo is available only on the canonical endpoint");
    if (destinationChainId <= 0n || amount <= 0n) throw new Error("Destination chain and amount must be positive");
    await this.assertRouteCapacity(destinationChainId,amount);
    return this.write("lockTo",[destinationChainId,address(recipient,"Recipient"),amount]);
  }

  async burnToOrigin(recipient: Address, amount: bigint): Promise<Hex> {
    const endpoint=await this.readEndpoint();
    if (endpoint.canonicalMode) throw new Error("burnToOrigin is available only on a wrapped-token endpoint");
    if (amount <= 0n) throw new Error("Amount must be positive");
    await this.assertRouteCapacity(endpoint.originChainId,amount);
    return this.write("burnToOrigin",[address(recipient,"Recipient"),amount]);
  }

  async isProcessed(messageId: Hex): Promise<boolean> {
    await this.assertChain();
    bytes32(messageId);
    return this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"processedMessages",args:[messageId]
    });
  }

  async getSentMessages(fromBlock: bigint, toBlock?: bigint) {
    await this.assertChain();
    return this.config.publicClient.getContractEvents({
      address:this.bridge,
      abi:bridgeAbi,
      eventName:"BridgeMessageSent",
      fromBlock,
      ...(toBlock === undefined ? {} : {toBlock})
    });
  }

  async relayerHealth(baseUrl: string): Promise<unknown> {
    return this.relayerRequest(baseUrl, "", "GET", "/health");
  }

  async listRelayerPending(baseUrl: string, apiToken: string): Promise<unknown> {
    return this.relayerRequest(baseUrl, apiToken, "GET", "/v1/pending");
  }

  async submitApprovalToRelayer(
    baseUrl: string,
    apiToken: string,
    messageId: Hex,
    approval: SignedBridgeMessage
  ): Promise<unknown> {
    await this.assertChain();
    bytes32(messageId);
    const validator = address(approval.validator, "Validator");
    const messageExistsOnSource = approval.digest;
    if (!/^0x[0-9a-fA-F]{64}$/.test(messageExistsOnSource)) throw new Error("Approval digest must be bytes32");
    const recovered = address(
      await recoverAddress({ hash: approval.digest, signature: approval.signature }),
      "Recovered validator"
    );
    if (recovered.toLowerCase() !== validator.toLowerCase()) {
      throw new Error("Approval signature does not match the declared validator");
    }
    const enabled = await this.config.publicClient.readContract({
      address: this.bridge, abi: bridgeAbi, functionName: "validators", args: [validator]
    });
    if (!enabled) throw new Error("Signer is not an enabled validator on this endpoint");
    return this.relayerRequest(baseUrl, apiToken, "POST", "/v1/approvals", {
      messageId, validator, signature: approval.signature
    });
  }

  async requestRelayerTransaction(
    baseUrl: string,
    apiToken: string,
    messageId: Hex
  ): Promise<unknown> {
    bytes32(messageId);
    return this.relayerRequest(baseUrl, apiToken, "POST", "/v1/relay", { messageId });
  }

  /// @notice Operator-only recovery request after reviewing a definitively reverted destination transaction.
  async requeueRelayerMessage(
    baseUrl: string,
    apiToken: string,
    messageId: Hex
  ): Promise<unknown> {
    bytes32(messageId);
    return this.relayerRequest(baseUrl, apiToken, "POST", "/v1/requeue", { messageId });
  }

  private async relayerRequest(
    baseUrl: string,
    apiToken: string,
    method: "GET" | "POST",
    path: string,
    body?: Record<string, string>
  ): Promise<unknown> {
    let base: URL;
    try { base = new URL(baseUrl); } catch { throw new Error("Relayer URL is invalid"); }
    const localHttp = base.protocol === "http:" &&
      (base.hostname === "localhost" || base.hostname === "127.0.0.1" || base.hostname === "::1");
    if (base.protocol !== "https:" && !localHttp) {
      throw new Error("Relayer URL must use HTTPS outside localhost");
    }
    if (path !== "/health" && apiToken.length < 32) {
      throw new Error("Relayer API token must contain at least 32 characters");
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (path !== "/health") headers.authorization = "Bearer " + apiToken;
    if (body) headers["content-type"] = "application/json";
    const response = await fetch(new URL(path, base), {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000)
    });
    const text = await response.text();
    let result: unknown;
    try { result = text ? JSON.parse(text) : {}; } catch { result = { raw: text }; }
    if (!response.ok) {
      const detail = result && typeof result === "object" && "error" in result
        ? String((result as { error: unknown }).error)
        : response.statusText;
      throw new Error("Bridge relayer HTTP " + response.status + ": " + detail);
    }
    return result;
  }

  async waitForTransaction(hash: Hex) {
    await this.assertChain();
    return this.config.publicClient.waitForTransactionReceipt({hash});
  }

  private async complete(
    method:"completeLock"|"completeBurn",
    message:BridgeMessage,
    approvals:readonly SignedBridgeMessage[],
    threshold:number
  ):Promise<Hex>{
    this.validateMessageShape(message);
    if(approvals.length<threshold) throw new Error("Not enough validator approvals for endpoint threshold");
    if(approvals.length>10) throw new Error("Too many validator approvals");

    const sorted=[...approvals].sort((a,b)=>{
      const left=BigInt(address(a.validator,"Validator"));
      const right=BigInt(address(b.validator,"Validator"));
      return left<right?-1:left>right?1:0;
    });
    const seen=new Set<string>();
    const signatures:Hex[]=[];
    for(const approval of sorted){
      const validator=address(approval.validator,"Validator");
      const key=validator.toLowerCase();
      if(seen.has(key)) throw new Error("Duplicate validator approval");
      seen.add(key);
      const digest=await this.config.publicClient.readContract({
        address:this.bridge,abi:bridgeAbi,functionName:"bridgeMessageDigest",args:[message]
      });
      if(approval.digest.toLowerCase()!==digest.toLowerCase()) throw new Error("Approval digest does not match this bridge message");
      const recovered=address(await recoverAddress({hash:digest,signature:approval.signature}),"Recovered signer");
      if(recovered.toLowerCase()!==key) throw new Error("Signature does not match its declared validator");
      const enabled=await this.config.publicClient.readContract({
        address:this.bridge,abi:bridgeAbi,functionName:"validators",args:[validator]
      });
      if(!enabled) throw new Error("An approval signer is no longer an enabled validator");
      signatures.push(approval.signature);
    }
    return this.write(method,[message,signatures]);
  }

  private async write(functionName:string,args:readonly unknown[]):Promise<Hex>{
    await this.assertChain();
    const walletClient=this.config.walletClient;
    if(!walletClient) throw new Error("WalletClient is required to submit bridge transactions");
    return walletClient.writeContract({
      account:this.account(),
      address:this.bridge,
      abi:bridgeAbi,
      functionName,
      args
    } as never);
  }

  private validateMessageShape(message:BridgeMessage):void{
    if(message.action!==1&&message.action!==2) throw new Error("Unsupported bridge action");
    if(message.amount<=0n||message.nonce<=0n) throw new Error("Amount and nonce must be positive");
    if(message.originChainId<=0n||message.sourceChainId<=0n||message.destinationChainId<=0n) throw new Error("Chain IDs must be positive");
    address(message.sourceBridge,"Source bridge");
    address(message.destinationBridge,"Destination bridge");
    address(message.sender,"Message sender");
    address(message.recipient,"Recipient");
    if(message.validUntil<=0n) throw new Error("Message expiry must be positive");
  }
}
