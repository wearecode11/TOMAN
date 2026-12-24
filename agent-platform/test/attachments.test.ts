import test from "node:test";
import assert from "node:assert/strict";
import { AttachmentService, MAX_ATTACHMENT_BYTES } from "../src/attachments.ts";
import { MemoryAgentStore } from "../src/store.ts";
import type { Principal } from "../src/types.ts";

const actor: Principal = {
  subject: "user-attachments",
  tenantId: "tenant-attachments",
  scopes: ["attachments:read", "attachments:write"],
  roles: ["user"]
};

test("text, Markdown, CSV and JSON files are stored and extracted for the owning conversation", async () => {
  const store = new MemoryAgentStore();
  const service = new AttachmentService(store);
  const files = [
    { name: "terms.txt", mime: "text/plain", body: "Contract terms: deliver within 5 business days." },
    { name: "notes.md", mime: "text/markdown", body: "# Legal notes\nReview the applicable law." },
    { name: "orders.csv", mime: "text/csv", body: "id,amount\n1,250" },
    { name: "fields.json", mime: "application/json", body: '{"contractId":"A-1","amount":250}' }
  ];

  const uploaded = [];
  for (const file of files) {
    uploaded.push(await service.upload(actor, "conversation-123", file.name, file.mime, Buffer.from(file.body, "utf8")));
  }
  assert.equal(uploaded.length, 4);
  assert.ok(uploaded.every((item) => item.extractionStatus === "extracted"));
  assert.ok(uploaded.every((item) => item.sha256.length === 64));

  const loaded = await service.loadForConversation(actor, "conversation-123", uploaded.map((item) => item.id));
  assert.equal(loaded.attachments.length, 4);
  assert.match(loaded.context, /Contract terms/);
  assert.match(loaded.context, /Legal notes/);
  assert.match(loaded.context, /id,amount/);
  assert.match(loaded.context, /contractId/);
  assert.match(loaded.context, /BEGIN UNTRUSTED ATTACHMENT/);
});

test("attachment records are isolated by tenant, user and conversation", async () => {
  const service = new AttachmentService(new MemoryAgentStore());
  const saved = await service.upload(actor, "conversation-owner", "private.txt", "text/plain", Buffer.from("private data"));
  await assert.rejects(
    () => service.loadForConversation({ ...actor, subject: "another-user" }, "conversation-owner", [saved.id]),
    /ATTACHMENT_NOT_FOUND_OR_NOT_OWNED/
  );
  await assert.rejects(
    () => service.loadForConversation({ ...actor, tenantId: "another-tenant" }, "conversation-owner", [saved.id]),
    /ATTACHMENT_NOT_FOUND_OR_NOT_OWNED/
  );
  await assert.rejects(
    () => service.loadForConversation(actor, "another-conversation", [saved.id]),
    /ATTACHMENT_NOT_FOUND_OR_NOT_OWNED/
  );
});

test("unsupported types, mismatched MIME types, invalid UTF-8 and invalid JSON are rejected", async () => {
  const service = new AttachmentService(new MemoryAgentStore());
  await assert.rejects(
    () => service.upload(actor, "conversation-123", "script.js", "application/javascript", Buffer.from("alert(1)")),
    /UNSUPPORTED_ATTACHMENT_TYPE/
  );
  await assert.rejects(
    () => service.upload(actor, "conversation-123", "terms.pdf", "text/plain", Buffer.from("not a PDF")),
    /UNSUPPORTED_ATTACHMENT_TYPE/
  );
  await assert.rejects(
    () => service.upload(actor, "conversation-123", "invalid.txt", "text/plain", Buffer.from([0xff, 0xfe])),
    /encoded data/
  );
  await assert.rejects(
    () => service.upload(actor, "conversation-123", "invalid.json", "application/json", Buffer.from("{bad json")),
    SyntaxError
  );
});

test("file names, conversation identifiers, duplicates and attachment count are validated", async () => {
  const service = new AttachmentService(new MemoryAgentStore());
  await assert.rejects(
    () => service.upload(actor, "conversation-123", "../secret.txt", "text/plain", Buffer.from("data")),
    /Invalid file name/
  );
  await assert.rejects(
    () => service.upload(actor, "short", "terms.txt", "text/plain", Buffer.from("data")),
    /Invalid string: must match pattern/
  );
  const first = await service.upload(actor, "conversation-123", "one.txt", "text/plain", Buffer.from("one"));
  await assert.rejects(
    () => service.loadForConversation(actor, "conversation-123", [first.id, first.id]),
    /DUPLICATE_ATTACHMENT_ID/
  );
  await assert.rejects(
    () => service.loadForConversation(actor, "conversation-123", Array.from({ length: 6 }, () => first.id)),
    /ATTACHMENT_COUNT_LIMIT_EXCEEDED/
  );
});

test("attachment sizes and extracted-context budgets are bounded", async () => {
  const service = new AttachmentService(new MemoryAgentStore());
  await assert.rejects(
    () => service.upload(actor, "conversation-123", "large.txt", "text/plain", Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61)),
    /ATTACHMENT_SIZE_INVALID/
  );
  const first = await service.upload(actor, "conversation-123", "part-one.txt", "text/plain", Buffer.alloc(60_000, 0x61));
  const second = await service.upload(actor, "conversation-123", "part-two.txt", "text/plain", Buffer.alloc(60_000, 0x62));
  await assert.rejects(
    () => service.loadForConversation(actor, "conversation-123", [first.id, second.id]),
    /ATTACHMENT_CONTEXT_LIMIT_EXCEEDED/
  );
});

test("malformed PDF signatures are rejected before parsing", async () => {
  const service = new AttachmentService(new MemoryAgentStore());
  await assert.rejects(
    () => service.upload(actor, "conversation-123", "fake.pdf", "application/pdf", Buffer.from("not a pdf document")),
    /INVALID_PDF_SIGNATURE/
  );
});

test("listForConversation exposes only metadata for the selected conversation", async () => {
  const service = new AttachmentService(new MemoryAgentStore());
  await service.upload(actor, "conversation-a", "a.txt", "text/plain", Buffer.from("A"));
  await service.upload(actor, "conversation-b", "b.txt", "text/plain", Buffer.from("B"));
  const listed = await service.listForConversation(actor, "conversation-a");
  assert.deepEqual(listed.map((item) => item.fileName), ["a.txt"]);
  assert.equal(JSON.stringify(listed).includes("contentBase64"), false);
  assert.equal(JSON.stringify(listed).includes("extractedText"), false);
});
