import { parseAbi } from "viem";

export const factoryAbi = parseAbi([
  "function tradeEscrow(uint256 tradeId) view returns (address)",
  "function nextTradeId() view returns (uint256)",
  "function tomanToken() view returns (address)"
]);

export const escrowAbi = parseAbi([
  "function tradeId() view returns (uint256)",
  "function factory() view returns (address)",
  "function tomanToken() view returns (address)",
  "function buyer() view returns (address)",
  "function seller() view returns (address)",
  "function arbitrator() view returns (address)",
  "function deliveryAttestor() view returns (address)",
  "function deliveryReviewQuorum() view returns (uint8)",
  "function deliveryReviewerCount() view returns (uint256)",
  "function deliveryReviewer(uint256 index) view returns (address)",
  "function milestoneReviewerCount(uint256 milestoneId) view returns (uint256)",
  "function milestoneReviewerAt(uint256 milestoneId,uint256 index) view returns (address)",
  "function totalAmount() view returns (uint128)",
  "function totalFunded() view returns (uint128)",
  "function remainingBalance() view returns (uint128)",
  "function totalAllocated() view returns (uint256)",
  "function totalClaimable() view returns (uint256)",
  "function totalClaimed() view returns (uint256)",
  "function fundingDeadline() view returns (uint64)",
  "function refundAfter() view returns (uint64)",
  "function agreementHash() view returns (bytes32)",
  "function agreementDigest() view returns (bytes32)",
  "function state() view returns (uint8)",
  "function milestoneCount() view returns (uint256)",
  "function milestone(uint256 milestoneId) view returns ((uint128 amount,uint64 releaseAt,bytes32 deliveryEvidenceHash,bytes32 deliveryAttestationDigest,uint64 deliveredAt,bytes32 buyerConfirmationHash,uint8 status,bool buyerConfirmed))",
  "function refundPending() view returns (bool)",
  "function refundExecuteAt() view returns (uint64)",
  "function disputeEvidenceHash() view returns (bytes32)",
  "function resolutionPending() view returns (bool)",
  "function resolutionExecuteAt() view returns (uint64)",
  "function resolutionSellerAward() view returns (uint128)",
  "function resolutionBuyerRefund() view returns (uint128)",
  "function resolutionDecisionHash() view returns (bytes32)",
  "function resolutionNonce() view returns (uint256)",
  "function claimable(address) view returns (uint256)",
  "function accountingInvariant() view returns (uint256 escrowLiabilities,uint256 tokenBalance,bool solvent)",
  "function deliveryAttestationDigest(uint256 milestoneId,bytes32 evidenceHash,uint64 deliveredAt,uint64 validUntil) view returns (bytes32)",
  "function deliveryReviewDigest(uint256 milestoneId,bytes32 evidenceHash,bytes32 attestationDigest,address reviewer,uint64 deliveredAt,uint64 validUntil) view returns (bytes32)",
  "function requestMilestoneRelease(uint256 milestoneId,bytes32 evidenceHash,uint64 deliveredAt,uint64 validUntil,bytes attestorSignature,address[] reviewers,bytes[] reviewerSignatures)"
]);

export const stateNames = [
  "Uninitialized", "Created", "Funded", "InProgress", "Disputed",
  "Settled", "Refunded", "Resolved", "Cancelled"
] as const;
export const milestoneStateNames = ["Pending", "ReleasePending", "Released"] as const;
