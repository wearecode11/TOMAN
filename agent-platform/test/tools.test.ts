import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAgentStore } from "../src/store.ts";
import { LegalKnowledgeService } from "../src/legal.ts";
import { ToolRegistry } from "../src/tools.ts";
import type { Principal } from "../src/types.ts";

const baseActor: Principal = {
  subject: "user-7", tenantId: "tenant-tools",
  scopes: ["contracts:draft", "actions:request"],
  roles: ["user"]
};

test("contract draft tool is draft-only and does not create a binding record", async () => {
  const store = new MemoryAgentStore();
  const tools = new ToolRegistry(store, new LegalKnowledgeService(store));
  const result = await tools.execute(baseActor, "contract_draft_prepare", {
    title: "Draft Logistics Agreement",
    contractType: "logistics service",
    jurisdiction: "IR",
    parties: [
      { legalName: "Shipper LLC", role: "shipper" },
      { legalName: "Carrier Co", role: "carrier" }
    ],
    keyTerms: { cargo: "20 tons", delivery: "Within 3 days" }
  });
  assert.equal(result.risk, "draft_only");
  const artifact = result.result as { status: string; content: string };
  assert.equal(artifact.status, "draft_only");
  assert.match(artifact.content, /پیش‌نویس غیرالزام‌آور/);
  assert.match(artifact.content, /Shipper LLC/);
  assert.match(artifact.content, /هیچ بند قانونی/);
});

test("tools are denied unless the required scope is present", async () => {
  const store = new MemoryAgentStore();
  const tools = new ToolRegistry(store, new LegalKnowledgeService(store));
  const actor = { ...baseActor, scopes: ["agent:chat"] };
  await assert.rejects(() => tools.execute(actor, "contract_draft_prepare", {
    title: "Agreement", contractType: "service", jurisdiction: "IR",
    parties: [{ legalName: "A", role: "buyer" }, { legalName: "B", role: "seller" }]
  }), /INSUFFICIENT_TOOL_SCOPE/);
});

test("external action requests create a pending approval and never execute the requested action", async () => {
  const store = new MemoryAgentStore();
  const tools = new ToolRegistry(store, new LegalKnowledgeService(store));
  const result = await tools.execute(baseActor, "request_external_action", {
    actionType: "carrier_booking",
    summary: "Book the selected shipment with the chosen provider",
    target: "shipment:123",
    parameters: { provider: "candidate-only", price: "1000" }
  });
  assert.equal(result.risk, "external");
  assert.equal(result.approval?.status, "pending");
  assert.equal(result.approval?.toolName, "carrier_booking");
  const saved = await store.get<{ status: string }>("tenant-tools", "user-7", "approval", result.approval!.id);
  assert.equal(saved?.status, "pending");
  assert.equal((result.result as { status: string }).status, "approval_required");
});

test("unknown tool names are rejected by the allowlist", async () => {
  const tools = new ToolRegistry(new MemoryAgentStore(), new LegalKnowledgeService(new MemoryAgentStore()));
  await assert.rejects(() => tools.execute(baseActor, "run-shell", {}), /TOOL_NOT_ALLOWED/);
});

test("commerce purchase request creates a scoped pending approval without placing an order or payment", async () => {
  const store = new MemoryAgentStore();
  const tools = new ToolRegistry(store, new LegalKnowledgeService(store));
  const actor = { ...baseActor, scopes: [...baseActor.scopes, "commerce:request"] };
  const result = await tools.execute(actor, "commerce_purchase_request", {
    merchantRef: "merchant-demo",
    productRef: "SKU-8842",
    quantity: 3,
    asset: "TOMAN",
    maxTotal: "125000",
    quoteRef: "quote-unverified-01"
  });
  assert.equal(result.risk, "external");
  assert.equal(result.approval?.status, "pending");
  assert.equal(result.approval?.toolName, "commerce.purchase");
  assert.equal((result.approval?.input as Record<string, unknown>).liveQuoteValidated, false);
  assert.equal((result.approval?.input as Record<string, unknown>).executionRequiresFreshQuote, true);
  assert.equal((result.result as { execution: string }).execution, "not_started");
  assert.match((result.result as { limitation: string }).limitation, /No merchant/);
  const saved = await store.get<{status:string}>(
    actor.tenantId, actor.subject, "approval", result.approval!.id
  );
  assert.equal(saved?.status, "pending");
  await assert.rejects(() => tools.execute(
    { ...actor, scopes: ["actions:request"] },
    "commerce_purchase_request",
    { merchantRef:"m",productRef:"p",quantity:1,asset:"DAI",maxTotal:"1" }
  ), /INSUFFICIENT_TOOL_SCOPE/);
});

