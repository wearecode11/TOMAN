import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileNonceReservations } from "../src/nonce-store.ts";

test("nonce reservations are persistent and single use", async () => {
  const root = await mkdtemp(path.join(tmpdir(),"toman-nonce-"));
  try {
    const store = new FileNonceReservations(root);
    await store.initialize();
    await store.reserve("escrow:signer",123n);
    await assert.rejects(() => store.reserve("escrow:signer",123n),/NONCE_ALREADY_USED/);
    await store.reserve("escrow:signer",124n);
    await store.reserve("another-escrow:signer",123n);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
