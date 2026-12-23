import test from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, keccak256, recoverAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ViemAttestationEncoder } from "../src/eip712.ts";
import type { AttestationPayload, Hex } from "../src/types.ts";

const hex = (n: string) => `0x${n.repeat(64)}` as Hex;
const payload: AttestationPayload = {
  attestationId: hex("1"),
  subjectCommitment: hex("2"),
  claimType: hex("3"),
  claimValueHash: hex("4"),
  purposeHash: hex("5"),
  scopesHash: hex("6"),
  consentId: hex("7"),
  issuedAt: 1_700_000_000,
  expiresAt: 1_700_000_300,
  nonce: 7n,
  evidenceHash: hex("8"),
  schemaVersion: 1,
};
const verifier = "0x000000000000000000000000000000000000dEaD";

test("scope hash matches Solidity abi.encode(string[]) semantics", async () => {
  const encoder = new ViemAttestationEncoder(31337, verifier, { async next() { return 7n; } });
  const actual = await encoder.hashScopes(["account:ownership", "identity:verified"]);
  const expected = keccak256(encodeAbiParameters([{ type: "string[]" }], [["account:ownership", "identity:verified"]]));
  assert.equal(actual, expected);
});

test("builds EIP-712 digest with verifier's exact domain and struct widths", async () => {
  const encoder = new ViemAttestationEncoder(31337, verifier, { async next() { return 7n; } });
  const digest = await encoder.digest(payload);
  assert.equal(digest, "0xef560c5c7b3007fadd3104daeb2992c1eaaf0cb8abf2094b3389a8162d81e5b8");
  assert.equal(await encoder.digest(payload), digest);
});

test("signature over the produced digest recovers the configured oracle signer", async () => {
  const encoder = new ViemAttestationEncoder(31337, verifier, { async next() { return 7n; } });
  const digest = await encoder.digest(payload);
  const account = privateKeyToAccount(("0x" + "11".repeat(32)) as Hex);
  const signature = await account.sign({ hash: digest });
  assert.equal((await recoverAddress({ hash: digest, signature })).toLowerCase(), account.address.toLowerCase());
});

test("rejects uint64 nonce overflow", async () => {
  const encoder = new ViemAttestationEncoder(31337, verifier, { async next() { return 18_446_744_073_709_551_616n; } });
  await assert.rejects(() => encoder.nextNonce(payload.subjectCommitment, payload.claimType), /uint64/);
});
