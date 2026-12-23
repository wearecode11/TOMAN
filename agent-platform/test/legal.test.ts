import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAgentStore } from "../src/store.ts";
import { LegalKnowledgeService } from "../src/legal.ts";
import type { Principal } from "../src/types.ts";

const actor: Principal = {
  subject: "curator",
  tenantId: "tenant-legal",
  scopes: ["legal:read", "legal:sources:write", "legal:sources:verify"],
  roles: ["legal_editor", "legal_source_verifier"]
};

test("legal source ingestion hashes content and search respects jurisdiction and effective dates", async () => {
  const store = new MemoryAgentStore();
  const legal = new LegalKnowledgeService(store);
  const source = await legal.ingest(actor, {
    jurisdiction: "IR",
    issuingAuthority: "Official source registry",
    title: "Illustrative commercial regulation",
    documentType: "regulation",
    officialIdentifier: "TEST-2026-01",
    sourceUrl: "https://laws.example.ir/regulation/test-2026",
    publicationDate: "2026-01-01",
    effectiveFrom: "2026-02-01",
    effectiveTo: "2026-12-31",
    status: "active",
    language: "fa",
    content: "This is a fictional test fixture about commercial contract obligations."
  });
  assert.equal(source.sourceSha256.length, 64);
  assert.equal(source.verifiedBy, "curator");

  const current = await legal.search(actor, "commercial contract obligations", "IR", "2026-06-01");
  assert.equal(current.length, 1);
  assert.equal(current[0]?.sourceId, source.id);

  const before = await legal.search(actor, "commercial contract obligations", "IR", "2026-01-15");
  assert.equal(before.length, 0);

  const after = await legal.search(actor, "commercial contract obligations", "IR", "2027-01-01");
  assert.equal(after.length, 0);

  const otherJurisdiction = await legal.search(actor, "commercial contract obligations", "US", "2026-06-01");
  assert.equal(otherJurisdiction.length, 0);
});

test("unverified sources are not returned as authoritative search results", async () => {
  const store = new MemoryAgentStore();
  const legal = new LegalKnowledgeService(store);
  const withoutVerifier = { ...actor, scopes: ["legal:read", "legal:sources:write"] };
  await legal.ingest(withoutVerifier, {
    jurisdiction: "IR",
    issuingAuthority: "Unreviewed source",
    title: "Unverified draft",
    documentType: "secondary",
    sourceUrl: "https://example.com/unverified",
    publicationDate: "2026-01-01",
    content: "An unverified legal source is not an authoritative citation."
  });
  const result = await legal.search(withoutVerifier, "unverified legal source", "IR", "2026-04-01");
  assert.equal(result.length, 0);
  await assert.rejects(() => legal.ingest(withoutVerifier, {
    jurisdiction: "IR",
    issuingAuthority: "Unreviewed source",
    title: "Attempted activation",
    documentType: "regulation",
    sourceUrl: "https://example.com/attempt",
    publicationDate: "2026-01-01",
    status: "active",
    content: "This attempt must fail because the principal lacks reviewer scope."
  }), /LEGAL_SOURCE_VERIFICATION_SCOPE_REQUIRED/);

  const withScopeButNoVerifierRole = { ...actor, roles: ["legal_editor"] };
  await assert.rejects(() => legal.ingest(withScopeButNoVerifierRole, {
    jurisdiction: "IR",
    issuingAuthority: "Attempted unapproved activation",
    title: "Active without verifier role",
    documentType: "regulation",
    sourceUrl: "https://example.com/role-check",
    publicationDate: "2026-01-01",
    status: "active",
    content: "An active source requires both a verification scope and verifier role."
  }), /LEGAL_SOURCE_VERIFICATION_SCOPE_REQUIRED/);
});

test("non-HTTPS legal source URLs are rejected", async () => {
  const legal = new LegalKnowledgeService(new MemoryAgentStore());
  await assert.rejects(() => legal.ingest(actor, {
    jurisdiction: "IR",
    issuingAuthority: "Example",
    title: "Unsafe URL",
    documentType: "secondary",
    sourceUrl: "http://example.com/law",
    publicationDate: "2026-01-01",
    content: "This source URL uses non-HTTPS and should be rejected."
  }));
});
