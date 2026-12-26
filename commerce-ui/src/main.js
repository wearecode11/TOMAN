import {
  BrowserProvider, Contract, AbiCoder, parseUnits, formatUnits, keccak256, toUtf8Bytes,
  getAddress, isAddress
} from "ethers";

const CHAIN_ID = 505n;
const FACTORY_ABI = [
  "function nextTradeId() view returns (uint256)",
  "function tradeEscrow(uint256) view returns (address)",
  "function tradeAgreementDigest(uint256,address,(address seller,address arbitrator,address deliveryAttestor,uint128 totalAmount,uint64 fundingDeadline,uint64 refundAfter,bytes32 agreementHash,uint128[] milestoneAmounts,address[] deliveryReviewers,uint8 deliveryReviewQuorum,uint64 signatureDeadline)) view returns (bytes32)",
  "function createTrade((address seller,address arbitrator,address deliveryAttestor,uint128 totalAmount,uint64 fundingDeadline,uint64 refundAfter,bytes32 agreementHash,uint128[] milestoneAmounts,address[] deliveryReviewers,uint8 deliveryReviewQuorum,uint64 signatureDeadline),bytes) returns (uint256,address)"
];
const ESCROW_ABI = [
  "function buyer() view returns (address)", "function seller() view returns (address)",
  "function arbitrator() view returns (address)", "function deliveryAttestor() view returns (address)",
  "function deliveryReviewQuorum() view returns (uint8)", "function deliveryReviewerCount() view returns (uint256)",
  "function deliveryReviewer(uint256) view returns (address)",
  "function deliveryReviewDigest(uint256,bytes32,bytes32,address,uint64,uint64) view returns (bytes32)",
  "function tomanToken() view returns (address)", "function totalAmount() view returns (uint128)",
  "function totalFunded() view returns (uint128)", "function remainingBalance() view returns (uint128)",
  "function fundingDeadline() view returns (uint64)", "function refundAfter() view returns (uint64)",
  "function state() view returns (uint8)", "function milestoneCount() view returns (uint256)",
  "function milestone(uint256) view returns (tuple(uint128 amount,uint64 releaseAt,bytes32 deliveryEvidenceHash,bytes32 deliveryAttestationDigest,uint64 deliveredAt,bytes32 buyerConfirmationHash,uint8 status,bool buyerConfirmed))",
  "function fund()", "function requestMilestoneRelease(uint256,bytes32,uint64,uint64,bytes,address[],bytes[])",
  "function confirmMilestoneDelivery(uint256,bytes32)", "function finalizeMilestoneRelease(uint256)",
  "function raiseDispute(bytes32)", "function resolveDispute(uint128,uint128,bytes32)",
  "function finalizeDisputeResolution()", "function requestRefund(bytes32)",
  "function finalizeRefund()", "function claim()"
];
const TOKEN_ABI = ["function approve(address,uint256) returns (bool)"];
const TRADE_TYPES = {
  TradeAgreement: [
    { name:"tradeId",type:"uint256" },{ name:"buyer",type:"address" },
    { name:"seller",type:"address" },{ name:"arbitrator",type:"address" },
    { name:"deliveryAttestor",type:"address" },{ name:"totalAmount",type:"uint128" },
    { name:"fundingDeadline",type:"uint64" },{ name:"refundAfter",type:"uint64" },
    { name:"agreementHash",type:"bytes32" },{ name:"milestoneAmountsHash",type:"bytes32" },
    { name:"deliveryReviewersHash",type:"bytes32" },{ name:"deliveryReviewQuorum",type:"uint8" },
    { name:"signatureDeadline",type:"uint64" }
  ]
};
const DELIVERY_TYPES = {
  DeliveryAttestation: [
    {name:"tradeId",type:"uint256"},{name:"milestoneId",type:"uint256"},
    {name:"evidenceHash",type:"bytes32"},{name:"deliveredAt",type:"uint64"},{name:"validUntil",type:"uint64"}
  ]
};
const DELIVERY_REVIEW_TYPES = {
  DeliveryReview: [
    {name:"tradeId",type:"uint256"},{name:"milestoneId",type:"uint256"},
    {name:"evidenceHash",type:"bytes32"},{name:"attestationDigest",type:"bytes32"},
    {name:"reviewer",type:"address"},{name:"deliveredAt",type:"uint64"},{name:"validUntil",type:"uint64"}
  ]
};
const CASE_REGISTRATION_TYPES = {
  DisputeRegistration: [
    {name:"tradeId",type:"uint256"},{name:"actor",type:"address"},
    {name:"evidenceHash",type:"bytes32"},{name:"evidenceIdsHash",type:"bytes32"},
    {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
};
const CASE_ACCESS_TYPES = {
  ArbitrationCaseAccess: [
    {name:"caseIdHash",type:"bytes32"},{name:"reader",type:"address"},
    {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
};
const ARBITRATION_DECISION_TYPES = {
  ArbitrationDecision: [
    {name:"tradeId",type:"uint256"},{name:"sellerAward",type:"uint128"},
    {name:"buyerRefund",type:"uint128"},{name:"decisionHash",type:"bytes32"},
    {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
};
const EVIDENCE_ACCESS_TYPES = {
  EvidenceAccess: [
    {name:"evidenceIdHash",type:"bytes32"},{name:"reader",type:"address"},
    {name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
};
const EVIDENCE_TYPES = {
  EvidenceUpload: [
    {name:"tradeId",type:"uint256"},{name:"milestoneId",type:"uint256"},
    {name:"uploader",type:"address"},{name:"evidenceHash",type:"bytes32"},
    {name:"contentTypeHash",type:"bytes32"},{name:"deadline",type:"uint64"},{name:"nonce",type:"uint256"}
  ]
};
let provider, signer, account, loadedTrade, loadedEscrow, loadedDocket, loadedReviewers = [], loadedReviewQuorum = 0;
let reviewedEvidenceId = "";
const $ = (id) => document.getElementById(id);
function log(message) { $("log").textContent += "\n" + message; $("log").scrollTop = $("log").scrollHeight; }
function fail(error) { const message = error?.shortMessage || error?.reason || error?.message || String(error); log("ERROR: " + message); }
function getFactoryAddress() {
  const value = $("factory").value.trim();
  if (!isAddress(value)) throw new Error("Enter a valid TradeFactory address.");
  return getAddress(value);
}
function getApiUrl() {
  const value = $("api").value.trim().replace(/\/$/, "");
  if (!/^https?:\/\//i.test(value)) throw new Error("Commerce API URL must be HTTP(S).");
  return value;
}
async function connect() {
  if (!window.ethereum) throw new Error("MetaMask or an EIP-1193 wallet is required.");
  provider = new BrowserProvider(window.ethereum);
  signer = await provider.getSigner();
  account = getAddress(await signer.getAddress());
  const network = await provider.getNetwork();
  $("wallet").textContent = account;
  $("network").textContent = "Chain " + network.chainId.toString();
  if (network.chainId !== CHAIN_ID) throw new Error("Switch MetaMask to DotOne Smart Chain (chain ID 505).");
  log("Connected wallet " + account);
}
async function requireWallet() {
  if (!signer) await connect();
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) throw new Error("Wrong network. Expected chain ID 505.");
}
function factoryContract() { return new Contract(getFactoryAddress(), FACTORY_ABI, provider); }
function factoryWithSigner() { return new Contract(getFactoryAddress(), FACTORY_ABI, signer); }
function escrowContract() {
  if (!loadedEscrow) throw new Error("Load a trade first.");
  return new Contract(loadedEscrow, ESCROW_ABI, provider);
}
function escrowWithSigner() {
  if (!loadedEscrow) throw new Error("Load a trade first.");
  return new Contract(loadedEscrow, ESCROW_ABI, signer);
}
function parseAmount(value) {
  const amount = String(value).trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/.test(amount)) throw new Error("Invalid TOMAN amount.");
  return parseUnits(amount, 18);
}
function hashBytes(bytes) { return keccak256(bytes); }
function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset=0; offset<bytes.length; offset+=chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset+chunkSize, bytes.length)));
  }
  return btoa(binary);
}
async function buildTerms() {
  const seller = getAddress($("seller").value.trim());
  const arbitrator = getAddress($("arbitrator").value.trim());
  const deliveryAttestor = getAddress($("attestor").value.trim());
  const buyer = getAddress($("buyer").value.trim());
  const deliveryReviewers = $("deliveryReviewers").value.split(/[\s,;]+/).map((value) => value.trim()).filter(Boolean).map(getAddress);
  const deliveryReviewQuorum = Number($("deliveryReviewQuorum").value);
  if (deliveryReviewers.length < 1 || deliveryReviewers.length > 5 ||
      new Set(deliveryReviewers.map((value) => value.toLowerCase())).size !== deliveryReviewers.length) {
    throw new Error("Define 1 to 5 unique independent delivery reviewers.");
  }
  if (!Number.isInteger(deliveryReviewQuorum) || deliveryReviewQuorum < 1 || deliveryReviewQuorum > deliveryReviewers.length) {
    throw new Error("Reviewer quorum must be between 1 and the number of configured reviewers.");
  }
  const totalAmount = parseAmount($("amount").value);
  const milestoneAmounts = $("milestones").value.split(",").map((x) => parseAmount(x));
  if (!milestoneAmounts.length || milestoneAmounts.length > 32) throw new Error("Define 1 to 32 milestones.");
  if (milestoneAmounts.reduce((a,b) => a+b, 0n) !== totalAmount) throw new Error("Milestone total must equal the trade total.");
  const independentParties = new Set([buyer,seller,arbitrator,deliveryAttestor].map(x => x.toLowerCase()));
  if (independentParties.size !== 4) {
    throw new Error("Buyer, seller, arbitrator and delivery attestor must be four distinct addresses.");
  }
  if (deliveryReviewers.some((reviewer) => independentParties.has(reviewer.toLowerCase()))) {
    throw new Error("Delivery reviewers must be separate from buyer, seller, arbitrator and attestor.");
  }
  const now = Math.floor(Date.now()/1000);
  const fundingDays = Number($("fundingDays").value);
  const refundBufferDays = Number($("refundBufferDays").value);
  const signatureDays = Number($("signatureDays").value);
  if (![fundingDays,refundBufferDays,signatureDays].every(x => Number.isInteger(x) && x >= 1 && x <= 365)) {
    throw new Error("Deadline day values must be integers between 1 and 365.");
  }
  const fundingDeadline = BigInt(now + fundingDays*86400);
  const refundAfter = fundingDeadline + BigInt(refundBufferDays*86400);
  const signatureDeadline = BigInt(now + signatureDays*86400);
  const ref = $("agreementRef").value.trim();
  if (!ref) throw new Error("Agreement reference is required.");
  const agreementHash = hashBytes(toUtf8Bytes(ref));
  return { seller, arbitrator, deliveryAttestor, deliveryReviewers, deliveryReviewQuorum,
    totalAmount, fundingDeadline, refundAfter, agreementHash, milestoneAmounts, signatureDeadline, buyer };
}
async function signTerms() {
  await requireWallet();
  const terms = await buildTerms();
  if (account.toLowerCase() !== terms.seller.toLowerCase()) throw new Error("Connect the seller wallet to sign the agreement.");
  const factory = factoryContract();
  const tradeId = await factory.nextTradeId();
  const network = await provider.getNetwork();
  const coder = AbiCoder.defaultAbiCoder();
  const milestoneAmountsHash = keccak256(coder.encode(["uint128[]"], [terms.milestoneAmounts]));
  const deliveryReviewersHash = keccak256(coder.encode(["address[]"], [terms.deliveryReviewers]));
  const domain = { name:"TOMAN Trade Factory", version:"1", chainId:Number(network.chainId), verifyingContract:getFactoryAddress() };
  const message = { tradeId, buyer:terms.buyer, seller:terms.seller, arbitrator:terms.arbitrator,
    deliveryAttestor:terms.deliveryAttestor, totalAmount:terms.totalAmount, fundingDeadline:terms.fundingDeadline,
    refundAfter:terms.refundAfter, agreementHash:terms.agreementHash, milestoneAmountsHash,
    deliveryReviewersHash, deliveryReviewQuorum:terms.deliveryReviewQuorum, signatureDeadline:terms.signatureDeadline };
  const digest = await factory.tradeAgreementDigest(tradeId, terms.buyer, {
    seller:terms.seller, arbitrator:terms.arbitrator, deliveryAttestor:terms.deliveryAttestor,
    totalAmount:terms.totalAmount, fundingDeadline:terms.fundingDeadline, refundAfter:terms.refundAfter,
    agreementHash:terms.agreementHash, milestoneAmounts:terms.milestoneAmounts,
    deliveryReviewers:terms.deliveryReviewers, deliveryReviewQuorum:terms.deliveryReviewQuorum,
    signatureDeadline:terms.signatureDeadline
  });
  const signature = await signer.signTypedData(domain, TRADE_TYPES, message);
  $("sellerSignature").value = signature;
  log("Seller signature created for trade ID " + tradeId.toString() + "; EIP-712 digest " + digest);
}
async function createTrade() {
  await requireWallet();
  const terms = await buildTerms();
  if (account.toLowerCase() !== terms.buyer.toLowerCase()) throw new Error("Connect the buyer wallet to create the trade.");
  const signature = $("sellerSignature").value.trim();
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error("Paste the seller EIP-712 signature.");
  const factory = factoryWithSigner();
  const value = {
    seller:terms.seller, arbitrator:terms.arbitrator, deliveryAttestor:terms.deliveryAttestor,
    totalAmount:terms.totalAmount, fundingDeadline:terms.fundingDeadline, refundAfter:terms.refundAfter,
    agreementHash:terms.agreementHash, milestoneAmounts:terms.milestoneAmounts,
    deliveryReviewers:terms.deliveryReviewers, deliveryReviewQuorum:terms.deliveryReviewQuorum,
    signatureDeadline:terms.signatureDeadline
  };
  const tx = await factory.createTrade(value, signature);
  log("Trade creation transaction " + tx.hash);
  await tx.wait();
  const id = (await factoryContract().nextTradeId()) - 1n;
  $("tradeId").value = id.toString();
  $("loadTradeId").value = id.toString();
  log("Trade " + id.toString() + " created.");
  await loadTrade();
}
async function loadTrade() {
  const id = $("loadTradeId").value.trim() || $("tradeId").value.trim();
  if (!/^[1-9][0-9]*$/.test(id)) throw new Error("Enter a valid trade ID.");
  const factory = factoryContract();
  const escrowAddress = await factory.tradeEscrow(BigInt(id));
  if (escrowAddress === "0x0000000000000000000000000000000000000000") throw new Error("Trade not found.");
  loadedTrade = id;
  loadedEscrow = getAddress(escrowAddress);
  $("tradeId").value = id;
  const c = escrowContract();
  const [buyer,seller,arbitrator,attestor,token,amount,funded,remaining,fundingDeadline,refundAfter,state,count,reviewQuorum,reviewerCount] = await Promise.all([
    c.buyer(),c.seller(),c.arbitrator(),c.deliveryAttestor(),c.tomanToken(),c.totalAmount(),
    c.totalFunded(),c.remainingBalance(),c.fundingDeadline(),c.refundAfter(),c.state(),c.milestoneCount(),
    c.deliveryReviewQuorum(),c.deliveryReviewerCount()
  ]);
  loadedReviewQuorum = Number(reviewQuorum);
  loadedReviewers = await Promise.all(Array.from({length:Number(reviewerCount)},(_,index)=>c.deliveryReviewer(index)));
  let text = "Trade ID: " + id + "\nEscrow: " + loadedEscrow + "\nState: " +
    ["Uninitialized","Created","Funded","InProgress","Disputed","Settled","Refunded","Resolved","Cancelled"][Number(state)] +
    "\nBuyer: " + buyer + "\nSeller: " + seller + "\nArbitrator: " + arbitrator +
    "\nDelivery attestor: " + attestor +
    "\nDelivery reviewers: " + loadedReviewers.join(", ") + "\nReviewer quorum: " + loadedReviewQuorum +
    "\nTOMAN token: " + token +
    "\nTotal: " + formatUnits(amount,18) + "\nFunded: " + formatUnits(funded,18) +
    "\nRemaining: " + formatUnits(remaining,18) + "\nFunding deadline: " + new Date(Number(fundingDeadline)*1000).toISOString() +
    "\nRefund after: " + new Date(Number(refundAfter)*1000).toISOString();
  $("tradeSummary").textContent = text;
  const list = $("milestoneList");
  list.replaceChildren();
  for (let i=1;i<=Number(count);i++) {
    const item = await c.milestone(i);
    const div = document.createElement("div");
    div.className = "card";
    div.textContent = "Milestone " + i + " — " + formatUnits(item.amount,18) + " TOMAN — " +
      ["Pending","ReleasePending","Released"][Number(item.status)] +
      "\nEvidence: " + item.deliveryEvidenceHash + "\nDelivered at: " + item.deliveredAt.toString() +
      "\nRelease at: " + item.releaseAt.toString() + "\nBuyer confirmed: " + String(item.buyerConfirmed);
    list.appendChild(div);
  }
  log("Loaded trade " + id + " from chain.");
}
async function refreshApi() {
  if (!loadedTrade) throw new Error("Load a trade first.");
  const response = await fetch(getApiUrl() + "/v1/trades/" + loadedTrade, { cache:"no-store" });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "API read failed.");
  $("tradeSummary").textContent = JSON.stringify(result, null, 2);
  log("Trade details refreshed from Commerce API.");
}
async function downloadEvidence() {
  await requireWallet();
  if (!loadedEscrow) throw new Error("Load a trade first.");
  const id = $("evidenceId").value.trim();
  if (!id) throw new Error("Enter an evidence ID first.");
  const deadline = BigInt(Math.floor(Date.now()/1000)+300);
  const nonce = BigInt(Date.now())*1000000n + BigInt(Math.floor(Math.random()*1000000));
  const evidenceIdHash = keccak256(toUtf8Bytes(id));
  const network = await provider.getNetwork();
  const domain = { name:"TOMAN Commerce Evidence", version:"1", chainId:Number(network.chainId), verifyingContract:loadedEscrow };
  const signed = await signer.signTypedData(domain, EVIDENCE_ACCESS_TYPES, {
    evidenceIdHash, reader:account, deadline, nonce
  });
  const response = await fetch(getApiUrl()+"/v1/evidence/"+id+"/read", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({reader:account,deadline:deadline.toString(),nonce:nonce.toString(),signature:signed})
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Evidence retrieval failed.");
  const binary = atob(result.dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i=0;i<binary.length;i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], {type:result.metadata.contentType});
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = "toman-evidence-" + id; link.click();
  URL.revokeObjectURL(url);
  reviewedEvidenceId = id;
  log("Encrypted evidence decrypted for this signed participant session. Inspect the downloaded file before signing any reviewer approval.");
}

async function fundTrade() {
  await requireWallet();
  const c = escrowWithSigner();
  if (account.toLowerCase() !== (await c.buyer()).toLowerCase()) throw new Error("Only the buyer may fund this escrow.");
  const tokenAddress = await c.tomanToken();
  const amount = await c.totalAmount();
  const token = new Contract(tokenAddress, TOKEN_ABI, signer);
  const tx1 = await token.approve(loadedEscrow, amount);
  log("Exact TOMAN approval " + tx1.hash);
  await tx1.wait();
  const tx2 = await c.fund();
  log("Funding " + tx2.hash);
  await tx2.wait();
  log("Trade funded.");
  await loadTrade();
}
async function uploadEvidence() {
  await requireWallet();
  if (!loadedTrade) throw new Error("Load a trade first.");
  const file = $("evidenceFile").files?.[0];
  if (!file) throw new Error("Select an evidence file first.");
  if (file.size > 10*1024*1024) throw new Error("Evidence must be 10 MB or smaller.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const data = "0x" + Array.from(bytes).map(x=>x.toString(16).padStart(2,"0")).join("");
  const evidenceHash = keccak256(data);
  const milestoneId = BigInt($("evidenceMilestone").value);
  const deadline = BigInt(Math.floor(Date.now()/1000)+300);
  const nonce = BigInt(Date.now()) * 1000000n + BigInt(Math.floor(Math.random()*1000000));
  const contentType = file.type || "application/octet-stream";
  const contentTypeHash = keccak256(toUtf8Bytes(contentType));
  const network = await provider.getNetwork();
  const domain = { name:"TOMAN Commerce Evidence", version:"1", chainId:Number(network.chainId), verifyingContract:loadedEscrow };
  const signature = await signer.signTypedData(domain, EVIDENCE_TYPES, {
    tradeId:BigInt(loadedTrade), milestoneId, uploader:account, evidenceHash,
    contentTypeHash, deadline, nonce
  });
  const body = {
    tradeId:loadedTrade, milestoneId:milestoneId.toString(), uploader:account, contentType,
    dataBase64:bytesToBase64(bytes), evidenceHash, deadline:deadline.toString(),
    nonce:nonce.toString(), signature
  };
  const response = await fetch(getApiUrl()+"/v1/evidence", {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Evidence upload failed.");
  $("evidenceHash").value = result.evidenceHash;
  $("evidenceId").value = result.id;
  reviewedEvidenceId = "";
  $("reviewAcknowledgement").checked = false;
  $("reviewerSignatures").value = "[]";
  log("Encrypted evidence stored. ID " + result.id + ", hash " + result.evidenceHash);
}
async function signDelivery() {
  await requireWallet();
  if (!loadedTrade) throw new Error("Load a trade first.");
  const c = escrowContract();
  if (account.toLowerCase() !== (await c.deliveryAttestor()).toLowerCase()) {
    throw new Error("Connect the delivery-attestor wallet named in the signed agreement.");
  }
  const evidenceHash = $("evidenceHash").value.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(evidenceHash)) throw new Error("Upload evidence or enter its bytes32 hash first.");
  const milestoneId = BigInt($("evidenceMilestone").value);
  const now = BigInt(Math.floor(Date.now()/1000));
  const deliveredAt = $("deliveredAt").value.trim() ? BigInt($("deliveredAt").value.trim()) : now;
  const validUntil = $("validUntil").value.trim() ? BigInt($("validUntil").value.trim()) : now + 24n*60n*60n;
  if (deliveredAt > now || now-deliveredAt > 30n*24n*60n*60n || validUntil < now || validUntil > now+7n*24n*60n*60n) {
    throw new Error("Delivery time must be within 30 days and signature expiry must be within the next 7 days.");
  }
  const network = await provider.getNetwork();
  const domain = { name:"TOMAN Trade Escrow", version:"1", chainId:Number(network.chainId), verifyingContract:loadedEscrow };
  const signed = await signer.signTypedData(domain, DELIVERY_TYPES, {
    tradeId:BigInt(loadedTrade), milestoneId, evidenceHash, deliveredAt, validUntil
  });
  $("deliveredAt").value = deliveredAt.toString();
  $("validUntil").value = validUntil.toString();
  $("attestorSignature").value = signed;
  log("Delivery attestation signed for trade " + loadedTrade + ", milestone " + milestoneId.toString() + ".");
}

function parseReviewerSignatures() {
  let parsed;
  try { parsed = JSON.parse($("reviewerSignatures").value || "[]"); }
  catch { throw new Error("Reviewer signatures must be valid JSON."); }
  if (!Array.isArray(parsed)) throw new Error("Reviewer signatures must be a JSON array.");
  return parsed.map((item) => {
    if (!item || typeof item.reviewer !== "string" || typeof item.signature !== "string" ||
        !isAddress(item.reviewer) || !/^0x[0-9a-fA-F]{130}$/.test(item.signature)) {
      throw new Error("Each reviewer entry must contain a wallet address and a 65-byte EIP-712 signature.");
    }
    return { reviewer:getAddress(item.reviewer), signature:item.signature };
  });
}
async function signDeliveryReview() {
  await requireWallet();
  if (!loadedTrade || !loadedEscrow) throw new Error("Load a trade first.");
  if (!$("reviewAcknowledgement").checked) {
    throw new Error("Confirm that you downloaded and independently inspected the encrypted evidence before signing.");
  }
  const evidenceId = $("evidenceId").value.trim();
  if (!evidenceId || reviewedEvidenceId !== evidenceId) {
    throw new Error("Download the current encrypted evidence in this reviewer session before signing.");
  }
  const c = escrowContract();
  if (!loadedReviewers.some((reviewer) => reviewer.toLowerCase() === account.toLowerCase())) {
    throw new Error("Connected wallet is not one of the delivery reviewers fixed in the signed agreement.");
  }
  if ([await c.buyer(),await c.seller(),await c.arbitrator(),await c.deliveryAttestor()]
      .some((value) => value.toLowerCase() === account.toLowerCase())) {
    throw new Error("Reviewer wallet must be separate from buyer, seller, arbitrator and delivery attestor.");
  }
  const evidenceHash = $("evidenceHash").value.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(evidenceHash)) throw new Error("A valid evidence hash is required.");
  const milestoneId = BigInt($("evidenceMilestone").value);
  const deliveredAt = BigInt($("deliveredAt").value.trim());
  const validUntil = BigInt($("validUntil").value.trim());
  const now = BigInt(Math.floor(Date.now()/1000));
  if (deliveredAt > now || now-deliveredAt > 30n*24n*60n*60n ||
      validUntil < now || validUntil > now+7n*24n*60n*60n) {
    throw new Error("Delivery time or signature expiry is outside the permitted window.");
  }
  const currentReviews = parseReviewerSignatures();
  if (currentReviews.some((item) => item.reviewer.toLowerCase() === account.toLowerCase())) {
    throw new Error("This reviewer has already signed.");
  }
  if (currentReviews.length >= loadedReviewers.length) throw new Error("All configured reviewer slots are filled.");
  const attestationDigest = await c.deliveryAttestationDigest(milestoneId,evidenceHash,deliveredAt,validUntil);
  const network = await provider.getNetwork();
  const domain = { name:"TOMAN Trade Escrow",version:"1",chainId:Number(network.chainId),verifyingContract:loadedEscrow };
  const signed = await signer.signTypedData(domain,DELIVERY_REVIEW_TYPES,{
    tradeId:BigInt(loadedTrade),milestoneId,evidenceHash,attestationDigest,
    reviewer:account,deliveredAt,validUntil
  });
  currentReviews.push({reviewer:account,signature:signed});
  $("reviewerSignatures").value = JSON.stringify(currentReviews,null,2);
  log("Independent delivery review signed by " + account + ". Collected " +
    currentReviews.length + "/" + loadedReviewQuorum + " required approvals.");
}
async function verifyDelivery() {
  if (!loadedTrade || !loadedEscrow) throw new Error("Load a trade first.");
  const milestoneId = BigInt($("evidenceMilestone").value);
  const evidenceId = $("evidenceId").value.trim();
  const evidenceHash = $("evidenceHash").value.trim();
  const deliveredAt = BigInt($("deliveredAt").value.trim());
  const validUntil = BigInt($("validUntil").value.trim());
  const attestorSignature = $("attestorSignature").value.trim();
  const reviewerSignatures = parseReviewerSignatures();
  if (reviewerSignatures.length < loadedReviewQuorum) {
    throw new Error("Independent reviewer quorum not met: " + reviewerSignatures.length + "/" + loadedReviewQuorum);
  }
  const response = await fetch(getApiUrl()+"/v1/delivery/verify", {
    method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({
      tradeId:loadedTrade,milestoneId:milestoneId.toString(),evidenceId,evidenceHash,
      deliveredAt:deliveredAt.toString(),validUntil:validUntil.toString(),signature:attestorSignature,
      reviewerSignatures
    })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Independent delivery and reviewer signatures not verified.");
  $("tradeSummary").textContent = JSON.stringify(result,null,2);
  log("Verified encrypted evidence binding, attestor signature and " + result.reviewers.length +
    " independent reviewer signatures. This does not independently sense physical delivery.");
}
async function requestRelease() {
  await requireWallet();
  const c = escrowWithSigner();
  if (account.toLowerCase() !== (await c.seller()).toLowerCase()) throw new Error("Only the seller may request milestone release.");
  const id = BigInt($("evidenceMilestone").value);
  const evidenceHash = $("evidenceHash").value.trim();
  const deliveredAt = BigInt($("deliveredAt").value.trim());
  const validUntil = BigInt($("validUntil").value.trim());
  const evidenceId = $("evidenceId").value.trim();
  const sig = $("attestorSignature").value.trim();
  const reviewerSignatures = parseReviewerSignatures();
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new Error("Paste the delivery attestor EIP-712 signature.");
  if (reviewerSignatures.length < loadedReviewQuorum) throw new Error("Independent reviewer quorum not met.");
  await verifyDelivery();
  const tx = await c.requestMilestoneRelease(
    id,evidenceHash,deliveredAt,validUntil,sig,
    reviewerSignatures.map((item) => item.reviewer),
    reviewerSignatures.map((item) => item.signature)
  );
  log("Milestone release requested " + tx.hash + " with evidence " + evidenceId + ".");
  await tx.wait();
  await loadTrade();
}
async function confirmDelivery() {
  await requireWallet();
  const c = escrowWithSigner();
  if (account.toLowerCase() !== (await c.buyer()).toLowerCase()) throw new Error("Only the buyer can confirm.");
  const tx = await c.confirmMilestoneDelivery(BigInt($("actionMilestone").value),$("confirmationHash").value.trim());
  log("Buyer confirmation " + tx.hash); await tx.wait(); await loadTrade();
}
async function finalizeRelease() {
  await requireWallet();
  const tx = await escrowWithSigner().finalizeMilestoneRelease(BigInt($("actionMilestone").value));
  log("Milestone release finalized " + tx.hash); await tx.wait(); await loadTrade();
}
async function registerArbitrationCase() {
  await requireWallet();
  if (!loadedTrade || !loadedEscrow) throw new Error("Load a trade first.");
  const c = escrowWithSigner();
  if (Number(await c.state()) !== 4) throw new Error("The escrow must already be in Disputed state.");
  const buyer = await c.buyer(), seller = await c.seller();
  if (account.toLowerCase() !== buyer.toLowerCase() && account.toLowerCase() !== seller.toLowerCase()) {
    throw new Error("Only buyer or seller may register a dispute case.");
  }
  const evidenceHash = $("disputeHash").value.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(evidenceHash)) throw new Error("Dispute evidence hash must be bytes32.");
  const ids = $("caseEvidenceIds").value.split(",").map(x=>x.trim()).filter(Boolean).sort();
  if (!ids.length || ids.length>32) throw new Error("Enter 1–32 encrypted evidence IDs for the arbitration docket.");
  const evidenceIdsHash = keccak256(toUtf8Bytes(JSON.stringify(ids)));
  const deadline = BigInt(Math.floor(Date.now()/1000)+600);
  const nonce = BigInt($("caseNonce").value.trim());
  const network = await provider.getNetwork();
  const domain = {name:"TOMAN Arbitration Docket",version:"1",chainId:Number(network.chainId),verifyingContract:loadedEscrow};
  const signature = await signer.signTypedData(domain,CASE_REGISTRATION_TYPES,{
    tradeId:BigInt(loadedTrade),actor:account,evidenceHash,evidenceIdsHash,deadline,nonce
  });
  const response = await fetch(getApiUrl()+"/v1/arbitration/cases",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({
      tradeId:loadedTrade,actor:account,evidenceHash,evidenceIds:ids,evidenceIdsHash,
      deadline:deadline.toString(),nonce:nonce.toString(),signature
    })
  });
  const result = await response.json();
  if(!response.ok) throw new Error(result.error||"Arbitration docket registration failed.");
  $("caseId").value = result.caseId;
  $("caseNonce").value = (nonce+1n).toString();
  log("Arbitration docket registered: "+result.caseId);
  return result.caseId;
}
async function raiseDispute() {
  await requireWallet();
  const c = escrowWithSigner();
  const buyer = await c.buyer(), seller = await c.seller();
  if (account.toLowerCase() !== buyer.toLowerCase() && account.toLowerCase() !== seller.toLowerCase()) {
    throw new Error("Only buyer or seller may open a dispute.");
  }
  const evidenceHash = $("disputeHash").value.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(evidenceHash)) throw new Error("Dispute evidence hash must be bytes32.");
  const tx = await c.raiseDispute(evidenceHash);
  log("Dispute opened " + tx.hash);
  await tx.wait();
  await registerArbitrationCase();
  await loadTrade();
}
async function viewArbitrationCase() {
  await requireWallet();
  if(!loadedEscrow) throw new Error("Load a trade first.");
  const caseId = $("caseId").value.trim();
  if(!/^[0-9a-f-]{36}$/i.test(caseId)) throw new Error("Enter or register a valid case ID.");
  const deadline = BigInt(Math.floor(Date.now()/1000)+300);
  const nonce = BigInt($("caseNonce").value.trim());
  const caseIdHash = keccak256(toUtf8Bytes(caseId));
  const network = await provider.getNetwork();
  const domain = {name:"TOMAN Arbitration Docket",version:"1",chainId:Number(network.chainId),verifyingContract:loadedEscrow};
  const signature = await signer.signTypedData(domain,CASE_ACCESS_TYPES,{
    caseIdHash,reader:account,deadline,nonce
  });
  const response = await fetch(getApiUrl()+"/v1/arbitration/cases/"+caseId+"/read",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({reader:account,deadline:deadline.toString(),nonce:nonce.toString(),signature})
  });
  const result = await response.json();
  if(!response.ok) throw new Error(result.error||"Arbitration docket could not be loaded.");
  loadedDocket = result;
  $("tradeSummary").textContent = JSON.stringify(result,null,2);
  $("caseNonce").value = (nonce+1n).toString();
  log("Signed arbitration case docket loaded.");
}

async function resolveDispute() {
  await requireWallet();
  const c = escrowWithSigner();
  if (account.toLowerCase() !== (await c.arbitrator()).toLowerCase()) throw new Error("Connect the named arbitrator wallet.");
  const caseId = $("caseId").value.trim();
  if(!/^[0-9a-f-]{36}$/i.test(caseId)) throw new Error("Register or enter a valid arbitration case ID first.");
  const sellerAward = parseAmount($("sellerAward").value);
  const buyerRefund = parseAmount($("buyerRefund").value);
  if (sellerAward > (1n<<128n)-1n || buyerRefund > (1n<<128n)-1n) throw new Error("Split amount too large.");
  const decisionHash = $("decisionHash").value.trim();
  if(!/^0x[0-9a-fA-F]{64}$/.test(decisionHash)) throw new Error("Decision hash must be bytes32.");
  const deadline = BigInt(Math.floor(Date.now()/1000)+600);
  const nonce = BigInt($("caseNonce").value.trim());
  const network = await provider.getNetwork();
  const domain = {name:"TOMAN Arbitration Docket",version:"1",chainId:Number(network.chainId),verifyingContract:loadedEscrow};
  const signature = await signer.signTypedData(domain,ARBITRATION_DECISION_TYPES,{
    tradeId:BigInt(loadedTrade),sellerAward,buyerRefund,decisionHash,deadline,nonce
  });
  const response = await fetch(getApiUrl()+"/v1/arbitration/cases/"+caseId+"/decision",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({
      arbitrator:account,sellerAward:sellerAward.toString(),buyerRefund:buyerRefund.toString(),
      decisionHash,deadline:deadline.toString(),nonce:nonce.toString(),signature
    })
  });
  const result = await response.json();
  if(!response.ok) throw new Error(result.error||"Arbitration decision rejected by docket service.");
  // The API nonce is consumed when the signed docket decision is recorded, even if wallet submission later fails.
  $("caseNonce").value = (nonce+1n).toString();
  const tx = await c.resolveDispute(sellerAward,buyerRefund,decisionHash);
  log("Arbitration decision registered. On-chain transaction "+tx.hash);
  await tx.wait();
  $("caseNonce").value = (nonce+1n).toString();
  await loadTrade();
}
async function executeSavedDecision() {
  await requireWallet();
  if(!loadedDocket?.decision) throw new Error("Load a docket with a recorded arbitrator decision first.");
  const c = escrowWithSigner();
  if(account.toLowerCase() !== (await c.arbitrator()).toLowerCase()) {
    throw new Error("Only the named arbitrator wallet can submit the saved decision.");
  }
  const decision = loadedDocket.decision;
  const tx = await c.resolveDispute(
    BigInt(decision.sellerAward),
    BigInt(decision.buyerRefund),
    decision.decisionHash
  );
  log("Saved arbitrator decision submitted on-chain: "+tx.hash);
  await tx.wait();
  await loadTrade();
}

async function finalizeDispute() {
  await requireWallet();
  const tx = await escrowWithSigner().finalizeDisputeResolution();
  log("Dispute resolution executed " + tx.hash); await tx.wait(); await loadTrade();
}
async function requestRefund() {
  await requireWallet();
  const c = escrowWithSigner();
  if (account.toLowerCase() !== (await c.buyer()).toLowerCase()) throw new Error("Only the buyer may request refund.");
  const tx = await c.requestRefund($("disputeHash").value.trim());
  log("Refund requested " + tx.hash); await tx.wait(); await loadTrade();
}
async function finalizeRefund() {
  await requireWallet();
  const tx = await escrowWithSigner().finalizeRefund();
  log("Refund finalized " + tx.hash); await tx.wait(); await loadTrade();
}
async function claim() {
  await requireWallet();
  const tx = await escrowWithSigner().claim();
  log("Claim " + tx.hash); await tx.wait(); await loadTrade();
}
function guard(fn) { return async () => { try { await fn(); } catch (error) { fail(error); } }; }

$("connect").addEventListener("click",guard(connect));
$("saveConfig").addEventListener("click",guard(async()=>{getFactoryAddress();getApiUrl();localStorage.setItem("toman-commerce-config",JSON.stringify({factory:$("factory").value.trim(),api:$("api").value.trim()}));log("Configuration saved locally.");}));
$("signTerms").addEventListener("click",guard(signTerms));
$("createTrade").addEventListener("click",guard(createTrade));
$("loadTrade").addEventListener("click",guard(loadTrade));
$("refreshApi").addEventListener("click",guard(refreshApi));
$("fund").addEventListener("click",guard(fundTrade));
$("uploadEvidence").addEventListener("click",guard(uploadEvidence));
$("downloadEvidence").addEventListener("click",guard(downloadEvidence));
$("signDelivery").addEventListener("click",guard(signDelivery));
$("signDeliveryReview").addEventListener("click",guard(signDeliveryReview));
$("verifyDelivery").addEventListener("click",guard(verifyDelivery));
$("requestRelease").addEventListener("click",guard(requestRelease));
$("confirmDelivery").addEventListener("click",guard(confirmDelivery));
$("finalizeRelease").addEventListener("click",guard(finalizeRelease));
$("raiseDispute").addEventListener("click",guard(raiseDispute));
$("registerCase").addEventListener("click",guard(registerArbitrationCase));
$("viewCase").addEventListener("click",guard(viewArbitrationCase));
$("executeSavedDecision").addEventListener("click",guard(executeSavedDecision));
$("resolveDispute").addEventListener("click",guard(resolveDispute));
$("finalizeDispute").addEventListener("click",guard(finalizeDispute));
$("requestRefund").addEventListener("click",guard(requestRefund));
$("finalizeRefund").addEventListener("click",guard(finalizeRefund));
$("claim").addEventListener("click",guard(claim));
try {
  const saved = JSON.parse(localStorage.getItem("toman-commerce-config") || "{}");
  if (saved.factory) $("factory").value = saved.factory;
  if (saved.api) $("api").value = saved.api;
} catch { /* ignore invalid UI preference storage */ }
