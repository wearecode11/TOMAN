import {
  getAddress, isAddress, keccak256, toHex, encodeAbiParameters, hashTypedData,
  parseAbiParameters, parseAbi, type Address, type Hex, type PublicClient, type WalletClient,
  type Account
} from "viem";

const factoryAbi = parseAbi([
  "function nextTradeId() view returns (uint256)",
  "function tradeAgreementDigest(uint256 tradeId,address buyer,(address seller,address arbitrator,address deliveryAttestor,uint128 totalAmount,uint64 fundingDeadline,uint64 refundAfter,bytes32 agreementHash,uint128[] milestoneAmounts,address[] deliveryReviewers,uint8 deliveryReviewQuorum,uint64 signatureDeadline) terms) view returns (bytes32)",
  "function tradeEscrow(uint256 tradeId) view returns (address)",
  "function createTrade((address seller,address arbitrator,address deliveryAttestor,uint128 totalAmount,uint64 fundingDeadline,uint64 refundAfter,bytes32 agreementHash,uint128[] milestoneAmounts,address[] deliveryReviewers,uint8 deliveryReviewQuorum,uint64 signatureDeadline) terms,bytes sellerSignature) returns (uint256 tradeId,address escrowAddress)"
]);
const escrowAbi = parseAbi([
  "function buyer() view returns (address)", "function seller() view returns (address)",
  "function arbitrator() view returns (address)", "function deliveryAttestor() view returns (address)",
  "function deliveryReviewQuorum() view returns (uint8)", "function deliveryReviewerCount() view returns (uint256)",
  "function deliveryReviewer(uint256) view returns (address)",
  "function milestoneReviewerCount(uint256) view returns (uint256)",
  "function milestoneReviewerAt(uint256,uint256) view returns (address)",
  "function tomanToken() view returns (address)", "function totalAmount() view returns (uint128)",
  "function remainingBalance() view returns (uint128)", "function state() view returns (uint8)",
  "function fundingDeadline() view returns (uint64)", "function refundAfter() view returns (uint64)",
  "function milestoneCount() view returns (uint256)",
  "function milestone(uint256) view returns ((uint128 amount,uint64 releaseAt,bytes32 deliveryEvidenceHash,bytes32 deliveryAttestationDigest,uint64 deliveredAt,bytes32 buyerConfirmationHash,uint8 status,bool buyerConfirmed))",
  "function deliveryAttestationDigest(uint256,bytes32,uint64,uint64) view returns (bytes32)",
  "function deliveryReviewDigest(uint256,bytes32,bytes32,address,uint64,uint64) view returns (bytes32)",
  "function fund()", "function requestMilestoneRelease(uint256,bytes32,uint64,uint64,bytes,address[],bytes[])",
  "function confirmMilestoneDelivery(uint256,bytes32)", "function finalizeMilestoneRelease(uint256)",
  "function raiseDispute(bytes32)", "function resolveDispute(uint128,uint128,bytes32)",
  "function finalizeDisputeResolution()", "function requestRefund(bytes32)", "function finalizeRefund()", "function claim()"
]);
const tokenAbi = parseAbi(["function approve(address spender,uint256 amount) returns (bool)"]);

const tradeAgreementTypes = {
  TradeAgreement: [
    {name:"tradeId",type:"uint256"},{name:"buyer",type:"address"},
    {name:"seller",type:"address"},{name:"arbitrator",type:"address"},
    {name:"deliveryAttestor",type:"address"},{name:"totalAmount",type:"uint128"},
    {name:"fundingDeadline",type:"uint64"},{name:"refundAfter",type:"uint64"},
    {name:"agreementHash",type:"bytes32"},{name:"milestoneAmountsHash",type:"bytes32"},
    {name:"deliveryReviewersHash",type:"bytes32"},{name:"deliveryReviewQuorum",type:"uint8"},
    {name:"signatureDeadline",type:"uint64"}
  ]
} as const;
const deliveryTypes = {
  DeliveryAttestation: [
    {name:"tradeId",type:"uint256"},{name:"milestoneId",type:"uint256"},
    {name:"evidenceHash",type:"bytes32"},{name:"deliveredAt",type:"uint64"},{name:"validUntil",type:"uint64"}
  ]
} as const;
const deliveryReviewTypes = {
  DeliveryReview: [
    {name:"tradeId",type:"uint256"},{name:"milestoneId",type:"uint256"},
    {name:"evidenceHash",type:"bytes32"},{name:"attestationDigest",type:"bytes32"},
    {name:"reviewer",type:"address"},{name:"deliveredAt",type:"uint64"},{name:"validUntil",type:"uint64"}
  ]
} as const;
const evidenceUploadTypes = {
  EvidenceUpload: [
    {name:"tradeId",type:"uint256"},{name:"milestoneId",type:"uint256"},
    {name:"uploader",type:"address"},{name:"evidenceHash",type:"bytes32"},
    {name:"contentTypeHash",type:"bytes32"},{name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
} as const;
const evidenceAccessTypes = {
  EvidenceAccess: [
    {name:"evidenceIdHash",type:"bytes32"},{name:"reader",type:"address"},
    {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
} as const;
const disputeRegistrationTypes = {
  DisputeRegistration: [
    {name:"tradeId",type:"uint256"},{name:"actor",type:"address"},
    {name:"evidenceHash",type:"bytes32"},{name:"evidenceIdsHash",type:"bytes32"},
    {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
} as const;
const arbitrationCaseAccessTypes = {
  ArbitrationCaseAccess: [
    {name:"caseIdHash",type:"bytes32"},{name:"reader",type:"address"},
    {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
} as const;
const arbitrationDecisionTypes = {
  ArbitrationDecision: [
    {name:"tradeId",type:"uint256"},{name:"sellerAward",type:"uint128"},
    {name:"buyerRefund",type:"uint128"},{name:"decisionHash",type:"bytes32"},
    {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
} as const;

export interface TradeTerms {
  seller: Address;
  arbitrator: Address;
  deliveryAttestor: Address;
  totalAmount: bigint;
  fundingDeadline: bigint;
  refundAfter: bigint;
  agreementHash: Hex;
  milestoneAmounts: readonly bigint[];
  deliveryReviewers: readonly Address[];
  deliveryReviewQuorum: number;
  signatureDeadline: bigint;
}
export interface TradeSnapshot {
  tradeId: bigint;
  escrow: Address;
  buyer: Address;
  seller: Address;
  arbitrator: Address;
  deliveryAttestor: Address;
  deliveryReviewers: readonly Address[];
  deliveryReviewQuorum: number;
  token: Address;
  totalAmount: bigint;
  remainingBalance: bigint;
  fundingDeadline: bigint;
  refundAfter: bigint;
  state: number;
  milestones: readonly {
    id: bigint; amount: bigint; releaseAt: bigint; evidenceHash: Hex;
    attestationDigest: Hex; deliveredAt: bigint; status: number; buyerConfirmed: boolean;
  }[];
}
export interface CommerceSdkConfig {
  publicClient: PublicClient;
  walletClient: WalletClient;
  chainId: number;
  factory: Address;
  apiUrl: string;
}
export interface EvidenceUploadResult {
  id: string; evidenceHash: Hex; ciphertextHash: Hex; sizeBytes: number; contentType: string;
}
export interface DisputeCaseResult { caseId: string; tradeId: string; evidenceHash: Hex; }
export interface DecisionResult { caseId: string; calldata: Hex; transactionHash: Hex; }
export interface ArbitrationDocket {
  case: {
    caseId: string; tradeId: string; escrow: Address; openedBy: Address;
    evidenceHash: Hex; evidenceIds: readonly string[]; evidenceIdsHash: Hex;
    createdAt: number;
  };
  decision: null | {
    caseId: string; tradeId: string; arbitrator: Address; sellerAward: string;
    buyerRefund: string; decisionHash: Hex; deadline: string; nonce: string; signature: Hex;
    createdAt: number;
  };
}

function address(value: string): Address {
  if (!isAddress(value)) throw new Error("Invalid EVM address");
  return getAddress(value);
}
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset=0; offset<bytes.length; offset+=0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset+0x8000, bytes.length)));
  }
  return btoa(binary);
}
function responseError(payload: unknown): string {
  if (payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string") return payload.error;
  return "Commerce API request failed";
}

export class TomanCommerceSdk {
  readonly config: CommerceSdkConfig;
  readonly factory: Address;
  constructor(config: CommerceSdkConfig) {
    if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) throw new Error("Invalid chain ID");
    if (!/^https?:\/\//i.test(config.apiUrl)) throw new Error("Commerce API URL must use HTTP(S)");
    this.config = config;
    this.factory = address(config.factory);
  }

  private account(): Account {
    const value = this.config.walletClient.account;
    if (!value) throw new Error("WalletClient must be configured with a connected account");
    return value;
  }
  private async assertChain(): Promise<void> {
    const chain = this.config.walletClient.chain;
    if (chain && chain.id !== this.config.chainId) throw new Error("Wallet is connected to the wrong chain");
    if (this.config.publicClient.chain && this.config.publicClient.chain.id !== this.config.chainId) {
      throw new Error("Public client is connected to the wrong chain");
    }
  }
  async signTradeAgreement(input: { buyer: Address; terms: TradeTerms }): Promise<{ tradeId: bigint; signature: Hex; agreementDigest: Hex }> {
    await this.assertChain();
    const account = this.account();
    if (account.address.toLowerCase() !== input.terms.seller.toLowerCase()) {
      throw new Error("Connected wallet must be the seller named in the agreement");
    }
    const buyer = address(input.buyer);
    const tradeId = await this.config.publicClient.readContract({
      address:this.factory,abi:factoryAbi,functionName:"nextTradeId"
    });
    const milestoneAmountsHash = keccak256(encodeAbiParameters(
      parseAbiParameters("uint128[]"), [input.terms.milestoneAmounts]
    ));
    const deliveryReviewersHash = keccak256(encodeAbiParameters(
      parseAbiParameters("address[]"), [input.terms.deliveryReviewers]
    ));
    const message = {
      tradeId,buyer,seller:input.terms.seller,arbitrator:input.terms.arbitrator,
      deliveryAttestor:input.terms.deliveryAttestor,totalAmount:input.terms.totalAmount,
      fundingDeadline:input.terms.fundingDeadline,refundAfter:input.terms.refundAfter,
      agreementHash:input.terms.agreementHash,milestoneAmountsHash,deliveryReviewersHash,
      deliveryReviewQuorum:input.terms.deliveryReviewQuorum,
      signatureDeadline:input.terms.signatureDeadline
    };
    const domain = {name:"TOMAN Trade Factory",version:"1",chainId:this.config.chainId,verifyingContract:this.factory};
    const localDigest = hashTypedData({domain,types:tradeAgreementTypes,primaryType:"TradeAgreement",message});
    const contractDigest = await this.config.publicClient.readContract({
      address:this.factory,abi:factoryAbi,functionName:"tradeAgreementDigest",
      args:[tradeId,buyer,input.terms]
    });
    if (localDigest.toLowerCase() !== contractDigest.toLowerCase()) {
      throw new Error("SDK EIP-712 digest does not match the deployed TradeFactory");
    }
    const signature = await this.config.walletClient.signTypedData({
      account,domain,types:tradeAgreementTypes,primaryType:"TradeAgreement",message
    });
    return {tradeId,signature,agreementDigest:localDigest};
  }

  async createTrade(input:{terms:TradeTerms;sellerSignature:Hex;buyer?:Address}):Promise<Hex>{
    await this.assertChain();
    const account=this.account();
    if(input.buyer && account.address.toLowerCase()!==input.buyer.toLowerCase()) throw new Error("Connected wallet must be the buyer");
    return this.writeContract({
      account,address:this.factory,abi:factoryAbi,functionName:"createTrade",
      args:[input.terms,input.sellerSignature]
    });
  }

  async readTrade(tradeId:bigint):Promise<TradeSnapshot>{
    const escrow=await this.config.publicClient.readContract({
      address:this.factory,abi:factoryAbi,functionName:"tradeEscrow",args:[tradeId]
    });
    if(escrow.toLowerCase()==="0x0000000000000000000000000000000000000000") throw new Error("Trade not found");
    const addressValue=getAddress(escrow);
    const [buyer,seller,arbitrator,deliveryAttestor,deliveryReviewQuorum,reviewerCount,token,totalAmount,remainingBalance,fundingDeadline,refundAfter,state,count] =
      await Promise.all([
        "buyer","seller","arbitrator","deliveryAttestor","deliveryReviewQuorum","deliveryReviewerCount",
        "tomanToken","totalAmount","remainingBalance",
        "fundingDeadline","refundAfter","state","milestoneCount"
      ].map((name)=>this.config.publicClient.readContract({
        address:addressValue,abi:escrowAbi,functionName:name as never
      } as never))) as unknown as [Address,Address,Address,Address,bigint,bigint,Address,bigint,bigint,bigint,bigint,number,bigint];
    const deliveryReviewers = await Promise.all(Array.from({length:Number(reviewerCount)},async(_,index)=>
      this.config.publicClient.readContract({address:addressValue,abi:escrowAbi,functionName:"deliveryReviewer",args:[BigInt(index)]})
    ));
    const milestones=await Promise.all(Array.from({length:Number(count)},async(_,index)=>{
      const item=await this.config.publicClient.readContract({
        address:addressValue,abi:escrowAbi,functionName:"milestone",args:[BigInt(index+1)]
      });
      return {
        id:BigInt(index+1),amount:item.amount,releaseAt:item.releaseAt,evidenceHash:item.deliveryEvidenceHash,
        attestationDigest:item.deliveryAttestationDigest,deliveredAt:item.deliveredAt,status:Number(item.status),
        buyerConfirmed:item.buyerConfirmed
      };
    }));
    return {tradeId,escrow:addressValue,buyer,seller,arbitrator,deliveryAttestor,
      deliveryReviewers,deliveryReviewQuorum:Number(deliveryReviewQuorum),token,totalAmount,
      remainingBalance,fundingDeadline,refundAfter,state:Number(state),milestones};
  }

  async fundTrade(escrow:Address):Promise<Hex>{
    await this.assertChain();
    const account=this.account(), target=address(escrow);
    const [buyer,token,amount]=await Promise.all([
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"buyer"}),
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"tomanToken"}),
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"totalAmount"})
    ]);
    if(account.address.toLowerCase()!==buyer.toLowerCase()) throw new Error("Only the buyer can fund");
    const approval=await this.writeContract({
      account,address:token,abi:tokenAbi,functionName:"approve",args:[target,amount]
    });
    await this.config.publicClient.waitForTransactionReceipt({hash:approval});
    return this.writeContract({account,address:target,abi:escrowAbi,functionName:"fund"});
  }

  async signDeliveryAttestation(input:{escrow:Address;tradeId:bigint;milestoneId:bigint;evidenceHash:Hex;deliveredAt:bigint;validUntil:bigint}):Promise<Hex>{
    await this.assertChain();
    const account=this.account(), target=address(input.escrow);
    const signer=await this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"deliveryAttestor"});
    if(account.address.toLowerCase()!==signer.toLowerCase()) throw new Error("Connected wallet is not the delivery attestor");
    return this.config.walletClient.signTypedData({
      account,domain:{name:"TOMAN Trade Escrow",version:"1",chainId:this.config.chainId,verifyingContract:target},
      types:deliveryTypes,primaryType:"DeliveryAttestation",
      message:{tradeId:input.tradeId,milestoneId:input.milestoneId,evidenceHash:input.evidenceHash,
        deliveredAt:input.deliveredAt,validUntil:input.validUntil}
    });
  }

  async signDeliveryReview(input:{
    escrow:Address;tradeId:bigint;milestoneId:bigint;evidenceHash:Hex;
    deliveredAt:bigint;validUntil:bigint;reviewer?:Address
  }):Promise<{reviewer:Address;signature:Hex}>{
    await this.assertChain();
    const account=this.account(), target=address(input.escrow);
    const reviewer=input.reviewer ? address(input.reviewer) : account.address;
    if(account.address.toLowerCase()!==reviewer.toLowerCase()) throw new Error("Connected wallet must match the reviewer address");
    const [buyer,seller,arbitrator,attestor,reviewerCount]=await Promise.all([
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"buyer"}),
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"seller"}),
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"arbitrator"}),
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"deliveryAttestor"}),
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"deliveryReviewerCount"})
    ]);
    const configured=await Promise.all(Array.from({length:Number(reviewerCount)},(_,index)=>
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"deliveryReviewer",args:[BigInt(index)]})
    ));
    if(!configured.some(value=>value.toLowerCase()===reviewer.toLowerCase())) throw new Error("Wallet is not an agreed delivery reviewer");
    if([buyer,seller,arbitrator,attestor].some(value=>value.toLowerCase()===reviewer.toLowerCase())) {
      throw new Error("Delivery reviewer must be independent of all trade parties and the attestor");
    }
    const attestationDigest=await this.config.publicClient.readContract({
      address:target,abi:escrowAbi,functionName:"deliveryAttestationDigest",
      args:[input.milestoneId,input.evidenceHash,input.deliveredAt,input.validUntil]
    });
    const domain={name:"TOMAN Trade Escrow",version:"1",chainId:this.config.chainId,verifyingContract:target};
    const message={tradeId:input.tradeId,milestoneId:input.milestoneId,evidenceHash:input.evidenceHash,
      attestationDigest,reviewer,deliveredAt:input.deliveredAt,validUntil:input.validUntil};
    const signature=await this.config.walletClient.signTypedData({
      account,domain,types:deliveryReviewTypes,primaryType:"DeliveryReview",message
    });
    return {reviewer,signature};
  }

  async requestMilestoneRelease(input:{
    escrow:Address;tradeId:bigint;milestoneId:bigint;evidenceId:string;evidenceHash:Hex;
    deliveredAt:bigint;validUntil:bigint;attestorSignature:Hex;
    reviewerSignatures:readonly {reviewer:Address;signature:Hex}[]
  }):Promise<Hex>{
    await this.assertChain();
    const account=this.account(), target=address(input.escrow);
    const seller=await this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"seller"});
    if(account.address.toLowerCase()!==seller.toLowerCase()) throw new Error("Only seller can request release");
    await this.verifyDelivery({
      tradeId:input.tradeId,milestoneId:input.milestoneId,evidenceId:input.evidenceId,
      evidenceHash:input.evidenceHash,deliveredAt:input.deliveredAt,validUntil:input.validUntil,
      signature:input.attestorSignature,reviewerSignatures:input.reviewerSignatures
    });
    const reviewers=input.reviewerSignatures.map(item=>address(item.reviewer));
    const signatures=input.reviewerSignatures.map(item=>item.signature);
    return this.writeContract({
      account,address:target,abi:escrowAbi,functionName:"requestMilestoneRelease",
      args:[input.milestoneId,input.evidenceHash,input.deliveredAt,input.validUntil,
        input.attestorSignature,reviewers,signatures]
    });
  }

  async uploadEvidence(input:{tradeId:bigint;escrow:Address;milestoneId:bigint;contentType:string;data:Uint8Array;nonce:bigint;deadline:bigint}):Promise<EvidenceUploadResult>{
    await this.assertChain();
    const account=this.account(), target=address(input.escrow);
    const evidenceHash=keccak256(toHex(input.data));
    const contentTypeHash=keccak256(toHex(input.contentType));
    const signed=await this.config.walletClient.signTypedData({
      account,domain:{name:"TOMAN Commerce Evidence",version:"1",chainId:this.config.chainId,verifyingContract:target},
      types:evidenceUploadTypes,primaryType:"EvidenceUpload",
      message:{tradeId:input.tradeId,milestoneId:input.milestoneId,uploader:account.address,
        evidenceHash,contentTypeHash,deadline:input.deadline,nonce:input.nonce}
    });
    const response=await fetch(this.api("/v1/evidence"),{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({tradeId:input.tradeId.toString(),milestoneId:input.milestoneId.toString(),
        uploader:account.address,contentType:input.contentType,dataBase64:base64(input.data),evidenceHash,
        deadline:input.deadline.toString(),nonce:input.nonce.toString(),signature:signed})
    });
    const result=await response.json() as EvidenceUploadResult|{error:string};
    if(!response.ok) throw new Error(responseError(result));
    return result as EvidenceUploadResult;
  }

  async verifyDelivery(input:{
    tradeId:bigint;milestoneId:bigint;evidenceId:string;evidenceHash:Hex;
    deliveredAt:bigint;validUntil:bigint;signature:Hex;
    reviewerSignatures:readonly {reviewer:Address;signature:Hex}[]
  }):Promise<{verified:true;digest:Hex;reviewers:readonly Address[];reviewQuorum:number}>{
    const response=await fetch(this.api("/v1/delivery/verify"),{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({...input,tradeId:input.tradeId.toString(),milestoneId:input.milestoneId.toString(),
        deliveredAt:input.deliveredAt.toString(),validUntil:input.validUntil.toString(),
        reviewerSignatures:input.reviewerSignatures.map(item=>({reviewer:item.reviewer,signature:item.signature}))})
    });
    const result=await response.json() as {verified:true;digest:Hex;reviewers:readonly Address[];reviewQuorum:number}|{error:string};
    if(!response.ok) throw new Error(responseError(result));
    return result as {verified:true;digest:Hex;reviewers:readonly Address[];reviewQuorum:number};
  }

  async raiseDispute(input:{tradeId:bigint;escrow:Address;evidenceHash:Hex;evidenceIds:readonly string[];deadline:bigint;nonce:bigint}):Promise<{transactionHash:Hex;caseId:string}>{
    await this.assertChain();
    const account=this.account(), target=address(input.escrow);
    const [buyer,seller]=await Promise.all([
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"buyer"}),
      this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"seller"})
    ]);
    if(account.address.toLowerCase()!==buyer.toLowerCase() && account.address.toLowerCase()!==seller.toLowerCase()){
      throw new Error("Only buyer or seller can open a dispute");
    }
    const tx=await this.writeContract({account,address:target,abi:escrowAbi,functionName:"raiseDispute",args:[input.evidenceHash]});
    await this.config.publicClient.waitForTransactionReceipt({hash:tx});
    const ids=[...input.evidenceIds].sort();
    const evidenceIdsHash=keccak256(toHex(JSON.stringify(ids)));
    const signed=await this.config.walletClient.signTypedData({
      account,domain:{name:"TOMAN Arbitration Docket",version:"1",chainId:this.config.chainId,verifyingContract:target},
      types:disputeRegistrationTypes,primaryType:"DisputeRegistration",
      message:{tradeId:input.tradeId,actor:account.address,evidenceHash:input.evidenceHash,evidenceIdsHash,
        deadline:input.deadline,nonce:input.nonce}
    });
    const response=await fetch(this.api("/v1/arbitration/cases"),{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({tradeId:input.tradeId.toString(),actor:account.address,evidenceHash:input.evidenceHash,
        evidenceIds:ids,evidenceIdsHash,deadline:input.deadline.toString(),nonce:input.nonce.toString(),signature:signed})
    });
    const result=await response.json() as {caseId:string}|{error:string};
    if(!response.ok) throw new Error(responseError(result));
    return {transactionHash:tx,caseId:(result as {caseId:string}).caseId};
  }

  async readArbitrationCase(input:{caseId:string;escrow:Address;deadline:bigint;nonce:bigint}):Promise<ArbitrationDocket>{
    await this.assertChain();
    const account=this.account(), target=address(input.escrow);
    const caseIdHash=keccak256(toHex(input.caseId));
    const signature=await this.config.walletClient.signTypedData({
      account,
      domain:{name:"TOMAN Arbitration Docket",version:"1",chainId:this.config.chainId,verifyingContract:target},
      types:arbitrationCaseAccessTypes,
      primaryType:"ArbitrationCaseAccess",
      message:{caseIdHash,reader:account.address,deadline:input.deadline,nonce:input.nonce}
    });
    const response=await fetch(this.api("/v1/arbitration/cases/"+input.caseId+"/read"),{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({
        reader:account.address,deadline:input.deadline.toString(),nonce:input.nonce.toString(),signature
      })
    });
    const result=await response.json() as ArbitrationDocket|{error:string};
    if(!response.ok) throw new Error(responseError(result));
    return result as ArbitrationDocket;
  }

  async submitArbitrationDecision(input:{caseId:string;tradeId:bigint;escrow:Address;sellerAward:bigint;buyerRefund:bigint;decisionHash:Hex;deadline:bigint;nonce:bigint}):Promise<DecisionResult>{
    await this.assertChain();
    const account=this.account(), target=address(input.escrow);
    const arbitrator=await this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"arbitrator"});
    if(account.address.toLowerCase()!==arbitrator.toLowerCase()) throw new Error("Connected wallet is not the named arbitrator");
    const remaining=await this.config.publicClient.readContract({address:target,abi:escrowAbi,functionName:"remainingBalance"});
    if(input.sellerAward+input.buyerRefund!==remaining) throw new Error("Arbitration split must equal the remaining escrow balance");
    const signed=await this.config.walletClient.signTypedData({
      account,domain:{name:"TOMAN Arbitration Docket",version:"1",chainId:this.config.chainId,verifyingContract:target},
      types:arbitrationDecisionTypes,primaryType:"ArbitrationDecision",
      message:{tradeId:input.tradeId,sellerAward:input.sellerAward,buyerRefund:input.buyerRefund,
        decisionHash:input.decisionHash,deadline:input.deadline,nonce:input.nonce}
    });
    const response=await fetch(this.api("/v1/arbitration/cases/"+input.caseId+"/decision"),{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({arbitrator:account.address,sellerAward:input.sellerAward.toString(),
        buyerRefund:input.buyerRefund.toString(),decisionHash:input.decisionHash,deadline:input.deadline.toString(),
        nonce:input.nonce.toString(),signature:signed})
    });
    const result=await response.json() as {calldata:Hex}|{error:string};
    if(!response.ok) throw new Error(responseError(result));
    const tx=await this.writeContract({
      account,address:target,abi:escrowAbi,functionName:"resolveDispute",
      args:[input.sellerAward,input.buyerRefund,input.decisionHash]
    });
    return {caseId:input.caseId,calldata:(result as {calldata:Hex}).calldata,transactionHash:tx};
  }

  async executeRecordedDecision(input:{caseId:string;escrow:Address;deadline:bigint;nonce:bigint}):Promise<Hex>{
    await this.assertChain();
    const account=this.account();
    const target=address(input.escrow);
    const docket=await this.readArbitrationCase({
      caseId:input.caseId,escrow:target,deadline:input.deadline,nonce:input.nonce
    });
    if(!docket.decision) throw new Error("No signed arbitration decision is recorded for this case");
    const arbitrator=await this.config.publicClient.readContract({
      address:target,abi:escrowAbi,functionName:"arbitrator"
    });
    if(account.address.toLowerCase()!==arbitrator.toLowerCase()) {
      throw new Error("Connected wallet is not the named arbitrator");
    }
    const sellerAward=BigInt(docket.decision.sellerAward);
    const buyerRefund=BigInt(docket.decision.buyerRefund);
    const remaining=await this.config.publicClient.readContract({
      address:target,abi:escrowAbi,functionName:"remainingBalance"
    });
    if(sellerAward+buyerRefund!==remaining) {
      throw new Error("Recorded arbitration split no longer matches the escrow's remaining balance");
    }
    return this.writeContract({
      account,address:target,abi:escrowAbi,functionName:"resolveDispute",
      args:[sellerAward,buyerRefund,docket.decision.decisionHash]
    });
  }

  private writeContract(request: unknown): Promise<Hex> {
    return this.config.walletClient.writeContract(request as never);
  }

  private api(path:string):string { return this.config.apiUrl.replace(/\/$/,"")+path; }
}
