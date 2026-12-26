import assert from "node:assert/strict";
import test from "node:test";
import {
  createSignatureEnvelopeV1,
  digestSignedPayload,
  getCryptoAlgorithm,
  parseSignatureEnvelopeV1
} from "../src/crypto-agility.ts";

const keyId = "a".repeat(64);

test("crypto inventory marks current P-256 active and PQC algorithms planned", () => {
  assert.equal(getCryptoAlgorithm("ECDSA-P256-SHA256")?.status, "active");
  assert.equal(getCryptoAlgorithm("ML-DSA-65")?.status, "planned");
  assert.equal(getCryptoAlgorithm("ML-KEM-768")?.status, "planned");
  assert.equal(getCryptoAlgorithm("unknown"), undefined);
});

test("versioned envelope binds payload digest and validates current algorithm", () => {
  const envelope = createSignatureEnvelopeV1({
    keyId,
    signature: "existing-signature",
    payload: "mandate-payload",
    signedAt: "2026-12-24T12:00:00.000Z"
  });
  assert.equal(envelope.version, 1);
  assert.equal(envelope.algorithm, "ECDSA-P256-SHA256");
  assert.equal(envelope.payloadDigest, digestSignedPayload("mandate-payload"));
  assert.deepEqual(parseSignatureEnvelopeV1(envelope), envelope);
});

test("versioned envelope rejects unknown, planned and malformed algorithms", () => {
  const base = {
    version: 1,
    algorithm: "ECDSA-P256-SHA256",
    keyId,
    signature: "signature",
    payloadDigest: "b".repeat(64),
    signedAt: "2026-12-24T12:00:00.000Z"
  };
  assert.throws(() => parseSignatureEnvelopeV1({ ...base, algorithm: "ML-DSA-65" }));
  assert.throws(() => parseSignatureEnvelopeV1({ ...base, version: 2 }));
  assert.throws(() => parseSignatureEnvelopeV1({ ...base, extra: true }));
  assert.throws(() => parseSignatureEnvelopeV1({ ...base, keyId: "not-a-key-id" }));
});
