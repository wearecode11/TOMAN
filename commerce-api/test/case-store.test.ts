import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ArbitrationCaseStore } from "../src/case-store.ts";

test("records signed arbitration dockets and decisions without overwriting", async () => {
  const root = await mkdtemp(path.join(tmpdir(),"toman-cases-"));
  try {
    const store = new ArbitrationCaseStore(root);
    await store.initialize();
    const record = await store.createCase({
      tradeId:"17",
      escrow:"0x0000000000000000000000000000000000000017",
      openedBy:"0x0000000000000000000000000000000000000018",
      evidenceHash:"0x"+"ab".repeat(32),
      evidenceIds:["f7b50ee7-f8d4-45f1-b5c9-4eabca991122"],
      evidenceIdsHash:"0x"+"cd".repeat(32),
      registrationSignature:"0x"+"11".repeat(65)
    });
    const readCase = await store.getCase(record.caseId);
    assert.equal(readCase.tradeId,"17");
    assert.equal(readCase.evidenceIds.length,1);

    const decision = await store.saveDecision({
      caseId:record.caseId,
      tradeId:"17",
      arbitrator:"0x0000000000000000000000000000000000000019",
      sellerAward:"60",
      buyerRefund:"40",
      decisionHash:"0x"+"22".repeat(32),
      deadline:"2000000000",
      nonce:"3",
      signature:"0x"+"33".repeat(65)
    });
    assert.equal((await store.getDecision(record.caseId)).sellerAward,"60");
    await assert.rejects(() => store.saveDecision({
      caseId:record.caseId,
      tradeId:"17",
      arbitrator:"0x0000000000000000000000000000000000000019",
      sellerAward:"60",
      buyerRefund:"40",
      decisionHash:"0x"+"22".repeat(32),
      deadline:"2000000000",
      nonce:"3",
      signature:"0x"+"33".repeat(65)
    }),/CASE_RECORD_ALREADY_EXISTS/);
    assert.equal(decision.caseId,record.caseId);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
