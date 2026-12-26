import test from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import {
  verifyDeliveryProof, deliveryAttestationTypes, verifyDeliveryReviews, deliveryReviewTypes
} from "../src/attestations.ts";

const attestor = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000000a1");
const other = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000000a2");
const escrow = "0x0000000000000000000000000000000000000505" as const;
const domain = { name:"TOMAN Trade Escrow", version:"1", chainId:505, verifyingContract:escrow };
const deliveredAt = 1_700_000_000n;
const validUntil = deliveredAt + 24n * 60n * 60n;
const evidenceHash = ("0x" + "ab".repeat(32)) as Hex;

const reviewerOne = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000000b1");
const reviewerTwo = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000000b2");
const reviewerThree = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000000b3");
const attestationDigest = ("0x" + "cd".repeat(32)) as Hex;

async function reviewFor(
  signer: typeof reviewerOne,
  reviewer: Address,
  overrides: Partial<{ milestoneId: bigint; evidenceHash: Hex; attestationDigest: Hex }> = {}
) {
  const message = {
    tradeId: 7n, milestoneId: overrides.milestoneId ?? 2n,
    evidenceHash: overrides.evidenceHash ?? evidenceHash,
    attestationDigest: overrides.attestationDigest ?? attestationDigest,
    reviewer, deliveredAt, validUntil
  };
  const signature = await signer.signTypedData({
    domain, types: deliveryReviewTypes, primaryType: "DeliveryReview", message
  });
  return { reviewer, signature };
}


async function proofFor(signer: typeof attestor, hash = evidenceHash) {
  const message = { tradeId:7n, milestoneId:2n, evidenceHash:hash, deliveredAt, validUntil };
  const signature = await signer.signTypedData({
    domain,
    types: deliveryAttestationTypes,
    primaryType: "DeliveryAttestation",
    message
  });
  return { ...message, signature };
}

test("accepts EIP-712 delivery proof signed by the agreement's attestor", async () => {
  const proof = await proofFor(attestor);
  const result = await verifyDeliveryProof({
    chainId:505, escrow, expectedAttestor:attestor.address, proof, nowSeconds:deliveredAt+60n
  });
  assert.equal(result.valid,true);
  assert.equal(result.signer.toLowerCase(),attestor.address.toLowerCase());
});

test("rejects a signature from a wallet other than the agreement's attestor", async () => {
  const proof = await proofFor(other);
  await assert.rejects(
    () => verifyDeliveryProof({chainId:505,escrow,expectedAttestor:attestor.address,proof,nowSeconds:deliveredAt+60n}),
    /INVALID_DELIVERY_ATTESTATION/
  );
});

test("rejects evidence or milestone tampering through the EIP-712 signature", async () => {
  const proof = await proofFor(attestor);
  await assert.rejects(
    () => verifyDeliveryProof({
      chainId:505,escrow,expectedAttestor:attestor.address,
      proof:{...proof,milestoneId:3n},nowSeconds:deliveredAt+60n
    }),
    /INVALID_DELIVERY_ATTESTATION/
  );
});

test("rejects a delivery timestamp from the future", async () => {
  const proof = await proofFor(attestor);
  await assert.rejects(
    () => verifyDeliveryProof({chainId:505,escrow,expectedAttestor:attestor.address,proof,nowSeconds:deliveredAt-1n}),
    /DELIVERY_ATTESTATION_FROM_FUTURE/
  );
});

test("accepts a recently verified historical delivery while the signature remains current", async () => {
  const historicalDeliveredAt = 1_700_000_000n;
  const now = historicalDeliveredAt + 15n * 24n * 60n * 60n;
  const currentExpiry = now + 24n * 60n * 60n;
  const message = {
    tradeId:7n, milestoneId:2n, evidenceHash, deliveredAt:historicalDeliveredAt, validUntil:currentExpiry
  };
  const signature = await attestor.signTypedData({
    domain,
    types: deliveryAttestationTypes,
    primaryType: "DeliveryAttestation",
    message
  });
  const result = await verifyDeliveryProof({
    chainId:505, escrow, expectedAttestor:attestor.address,
    proof:{...message,signature}, nowSeconds:now
  });
  assert.equal(result.valid,true);
});

test("rejects proofs older than thirty days", async () => {
  const proof = await proofFor(attestor);
  await assert.rejects(
    () => verifyDeliveryProof({
      chainId:505,escrow,expectedAttestor:attestor.address,proof,
      nowSeconds:deliveredAt+30n*24n*60n*60n+1n
    }),
    /DELIVERY_ATTESTATION_STALE/
  );
});

test("rejects proofs past their signed validity window", async () => {
  const proof = await proofFor(attestor);
  await assert.rejects(
    () => verifyDeliveryProof({
      chainId:505,escrow,expectedAttestor:attestor.address,proof,
      nowSeconds:validUntil+1n
    }),
    /DELIVERY_ATTESTATION_EXPIRED/
  );
});


test("accepts two independent reviewer signatures from the immutable trade reviewer set", async () => {
  const proof = await proofFor(attestor);
  const reviews = [
    await reviewFor(reviewerOne, reviewerOne.address),
    await reviewFor(reviewerTwo, reviewerTwo.address)
  ];
  const result = await verifyDeliveryReviews({
    chainId: 505, escrow, proof, attestationDigest,
    allowedReviewers: [reviewerOne.address, reviewerTwo.address, reviewerThree.address],
    quorum: 2, reviews
  });
  assert.equal(result.valid, true);
  assert.deepEqual(result.reviewers.map((value) => value.toLowerCase()), [
    reviewerOne.address.toLowerCase(), reviewerTwo.address.toLowerCase()
  ]);
});

test("rejects a reviewer set that does not meet the agreed quorum", async () => {
  const proof = await proofFor(attestor);
  const reviews = [await reviewFor(reviewerOne, reviewerOne.address)];
  await assert.rejects(() => verifyDeliveryReviews({
    chainId: 505, escrow, proof, attestationDigest,
    allowedReviewers: [reviewerOne.address, reviewerTwo.address], quorum: 2, reviews
  }), /DELIVERY_REVIEW_QUORUM_NOT_MET/);
});

test("rejects duplicate or non-configured reviewer wallets", async () => {
  const proof = await proofFor(attestor);
  const one = await reviewFor(reviewerOne, reviewerOne.address);
  await assert.rejects(() => verifyDeliveryReviews({
    chainId: 505, escrow, proof, attestationDigest,
    allowedReviewers: [reviewerOne.address, reviewerTwo.address], quorum: 2,
    reviews: [one, one]
  }), /DUPLICATE_DELIVERY_REVIEWER/);

  const unapproved = await reviewFor(reviewerThree, reviewerThree.address);
  await assert.rejects(() => verifyDeliveryReviews({
    chainId: 505, escrow, proof, attestationDigest,
    allowedReviewers: [reviewerOne.address, reviewerTwo.address], quorum: 1,
    reviews: [unapproved]
  }), /DELIVERY_REVIEWER_NOT_CONFIGURED/);
});

test("review signatures are bound to reviewer, trade, milestone, evidence and attestor digest", async () => {
  const proof = await proofFor(attestor);
  const valid = await reviewFor(reviewerOne, reviewerOne.address);
  const tampered = await reviewFor(reviewerTwo, reviewerTwo.address, {
    evidenceHash: ("0x" + "ef".repeat(32)) as Hex
  });
  await assert.rejects(() => verifyDeliveryReviews({
    chainId: 505, escrow, proof, attestationDigest,
    allowedReviewers: [reviewerOne.address, reviewerTwo.address], quorum: 2,
    reviews: [valid, tampered]
  }), /INVALID_DELIVERY_REVIEW_SIGNATURE/);
});

test("rejects duplicate reviewer configuration", async () => {
  const proof = await proofFor(attestor);
  const one = await reviewFor(reviewerOne, reviewerOne.address);
  await assert.rejects(() => verifyDeliveryReviews({
    chainId: 505, escrow, proof, attestationDigest,
    allowedReviewers: [reviewerOne.address, reviewerOne.address], quorum: 1,
    reviews: [one]
  }), /INVALID_DELIVERY_REVIEW_CONFIGURATION/);
});
