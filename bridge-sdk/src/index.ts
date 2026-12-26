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

export interface TomanBridgeSdkConfig {
  publicClient: PublicClient;
  walletClient: WalletClient;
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
    const account=this.config.walletClient.account;
    if (!account) throw new Error("WalletClient must be configured with a connected account");
    return account;
  }

  private async assertChain(): Promise<void> {
    if (this.config.walletClient.chain && this.config.walletClient.chain.id !== this.config.chainId) {
      throw new Error("WalletClient is connected to the wrong chain");
    }
    if (this.config.publicClient.chain && this.config.publicClient.chain.id !== this.config.chainId) {
      throw new Error("PublicClient is connected to the wrong chain");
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

  async readMessageId(message: BridgeMessage): Promise<Hex> {
    await this.assertChain();
    this.validateMessageShape(message);
    return this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"messageId",args:[message]
    });
  }

  async signMessage(message: BridgeMessage): Promise<SignedBridgeMessage> {
    await this.assertChain();
    this.validateMessageShape(message);
    const account=this.account();
    const validator=address(account.address,"Validator");
    const enabled=await this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"validators",args:[validator]
    });
    if (!enabled) throw new Error("Connected wallet is not an enabled validator on this endpoint");

    const domain={
      name:"TOMAN Bridge",
      version:"1",
      chainId:this.config.chainId,
      verifyingContract:this.bridge
    };
    const localDigest=hashTypedData({
      domain,
      types:bridgeMessageTypes,
      primaryType:"BridgeMessage",
      message
    });
    const onchainDigest=await this.config.publicClient.readContract({
      address:this.bridge,abi:bridgeAbi,functionName:"bridgeMessageDigest",args:[message]
    });
    if (localDigest.toLowerCase() !== onchainDigest.toLowerCase()) {
      throw new Error("Local EIP-712 digest does not match the destination bridge endpoint");
    }

    const signature=await this.config.walletClient.signTypedData({
      account,domain,types:bridgeMessageTypes,primaryType:"BridgeMessage",message
    });
    return {validator,signature,digest:localDigest};
  }

  async completeLock(message: BridgeMessage, approvals: readonly SignedBridgeMessage[]): Promise<Hex> {
    const endpoint=await this.readEndpoint();
    if (endpoint.canonicalMode) throw new Error("completeLock must be submitted to a destination wrapped-token endpoint");
    if (message.action !== 1) throw new Error("Message action must be LOCK_AND_MINT (1)");
    return this.complete("completeLock",message,approvals,endpoint.signatureThreshold);
  }

  async completeBurn(message: BridgeMessage, approvals: readonly SignedBridgeMessage[]): Promise<Hex> {
    const endpoint=await this.readEndpoint();
    if (!endpoint.canonicalMode) throw new Error("completeBurn must be submitted to the canonical TOMAN endpoint");
    if (message.action !== 2) throw new Error("Message action must be BURN_AND_RELEASE (2)");
    return this.complete("completeBurn",message,approvals,endpoint.signatureThreshold);
  }

  async lockTo(destinationChainId: bigint, recipient: Address, amount: bigint): Promise<Hex> {
    const endpoint=await this.readEndpoint();
    if (!endpoint.canonicalMode) throw new Error("lockTo is available only on the canonical endpoint");
    if (destinationChainId <= 0n || amount <= 0n) throw new Error("Destination chain and amount must be positive");
    return this.write("lockTo",[destinationChainId,address(recipient,"Recipient"),amount]);
  }

  async burnToOrigin(recipient: Address, amount: bigint): Promise<Hex> {
    const endpoint=await this.readEndpoint();
    if (endpoint.canonicalMode) throw new Error("burnToOrigin is available only on a wrapped-token endpoint");
    if (amount <= 0n) throw new Error("Amount must be positive");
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
    return this.config.walletClient.writeContract({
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
