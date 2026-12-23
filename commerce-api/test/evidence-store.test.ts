import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EncryptedEvidenceStore } from "../src/evidence-store.ts";

const key = "a".repeat(64);

test("stores evidence encrypted and restores it only through authenticated decryption", async () => {
  const root = await mkdtemp(path.join(tmpdir(),"toman-evidence-"));
  try {
    const store = new EncryptedEvidenceStore(root,key);
    await store.initialize();
    const plaintext = Buffer.from("%PDF-1.7 private delivery receipt");
    const result = await store.put({
      tradeId:"9",escrow:"0x0000000000000000000000000000000000000009",
      milestoneId:"1",uploader:"0x0000000000000000000000000000000000000011",
      contentType:"application/pdf",evidenceHash:"0x"+"ab".repeat(32),plaintext
    });
    const files = await readdir(root);
    assert.deepEqual(files.length,1);
    const raw = await readFile(path.join(root,files[0]!),"utf8");
    assert.equal(raw.includes(plaintext.toString("utf8")),false);
    assert.equal(raw.includes("ciphertext"),true);
    const restored = await store.get(result.id);
    assert.deepEqual(Buffer.from(restored.plaintext),plaintext);
    assert.equal(restored.metadata.evidenceHash,result.evidenceHash);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

test("rejects incorrectly sized encryption keys", () => {
  assert.throws(() => new EncryptedEvidenceStore("/tmp/not-used","1234"),/32 bytes/);
});

test("rejects empty or oversized evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(),"toman-evidence-limit-"));
  try {
    const store = new EncryptedEvidenceStore(root,key);
    await store.initialize();
    const input = {
      tradeId:"1",escrow:"0x0000000000000000000000000000000000000001",milestoneId:"1",
      uploader:"0x0000000000000000000000000000000000000002",contentType:"text/plain",
      evidenceHash:"0x"+"11".repeat(32),plaintext:new Uint8Array()
    };
    await assert.rejects(() => store.put(input),/EVIDENCE_SIZE_OUT_OF_RANGE/);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
