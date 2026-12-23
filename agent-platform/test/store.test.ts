import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAgentStore } from "../src/store.ts";

test("records are isolated by tenant and owner", async () => {
  const store = new MemoryAgentStore();
  await store.put("tenant-a", "user-a", "conversation", "conv-1", { message: "private A" });
  await store.put("tenant-a", "user-b", "conversation", "conv-1", { message: "private B" });
  await store.put("tenant-b", "user-a", "conversation", "conv-1", { message: "private C" });
  assert.deepEqual(await store.get("tenant-a", "user-a", "conversation", "conv-1"), { message: "private A" });
  assert.deepEqual(await store.get("tenant-a", "user-b", "conversation", "conv-1"), { message: "private B" });
  assert.equal(await store.get("tenant-b", "user-a", "conversation", "missing"), undefined);
});

test("stored values are returned as copies rather than mutable references", async () => {
  const store = new MemoryAgentStore();
  const original = { nested: { value: "kept" } };
  await store.put("tenant", "user", "draft", "id", original);
  original.nested.value = "changed";
  const loaded = await store.get<typeof original>("tenant", "user", "draft", "id");
  assert.equal(loaded?.nested.value, "kept");
  if (loaded) loaded.nested.value = "also changed";
  const reloaded = await store.get<typeof original>("tenant", "user", "draft", "id");
  assert.equal(reloaded?.nested.value, "kept");
});
