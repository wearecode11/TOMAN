import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { MemoryAgentStore } from "../src/store.ts";
import { OrganizationAccessService } from "../src/organizations.ts";
import { CarrierWebhookService } from "../src/carrier-webhooks.ts";
import type { Principal } from "../src/types.ts";

const secretHex = "a1".repeat(32);
const evidenceDigest = "ab".repeat(32);
function principal(tenantId: string, subject: string): Principal {
  return {
    tenantId, subject,
    scopes: ["organizations:create", "organizations:members:write", "carrier:webhooks:review"],
    roles: []
  };
}
function signedHeaders(eventId: string, body: Buffer, timestamp = String(Math.floor(Date.now() / 1000))) {
  const digest = createHmac("sha256", Buffer.from(secretHex, "hex"))
    .update(timestamp + "." + eventId + ".", "utf8")
    .update(body)
    .digest("hex");
  return { eventId, timestamp, signature: "sha256=" + digest };
}
function serviceFor(organizationId: string, tenantId = "carrier-tenant") {
  return new CarrierWebhookService(new MemoryAgentStore(), {
    TOMAN_CARRIER_WEBHOOK_CONFIG_JSON: JSON.stringify([{
      providerId: "test-carrier",
      tenantId,
      organizationId,
      secretHex,
      maxSkewSeconds: 300
    }])
  } as NodeJS.ProcessEnv);
}

test("carrier webhook HMAC, timestamp window, idempotency and human quarantine review", async () => {
  const store = new MemoryAgentStore();
  const organizations = new OrganizationAccessService(store);
  const admin = principal("carrier-tenant", "org-admin");
  const inspector = principal("carrier-tenant", "inspector-001");
  const observer = principal("carrier-tenant", "observer-001");
  const organization = await organizations.create(admin, "Carrier Webhook Review");
  await organizations.addMember(admin, organization.id, inspector.subject, ["inspector"]);
  await organizations.addMember(admin, organization.id, observer.subject, ["observer"]);
  const service = new CarrierWebhookService(store, {
    TOMAN_CARRIER_WEBHOOK_CONFIG_JSON: JSON.stringify([{
      providerId: "test-carrier", tenantId: admin.tenantId,
      organizationId: organization.id, secretHex, maxSkewSeconds: 300
    }])
  } as NodeJS.ProcessEnv);

  const body = Buffer.from(JSON.stringify({
    externalShipmentReference: "carrier-order-123",
    eventType: "delivered",
    occurredAt: "2026-12-26T10:00:00.000Z",
    proof: "not yet independently verified"
  }));
  const headers = signedHeaders("evt-001", body);
  const accepted = await service.verifyAndQuarantine("test-carrier", body, headers);
  assert.equal(accepted.duplicate, false);
  assert.equal(accepted.webhook.status, "pending_review");
  assert.equal(accepted.webhook.authoritativeTimeline, "not_appended");
  assert.equal(accepted.webhook.quarantineReason, "AWAITING_PROVIDER_MAPPING_AND_HUMAN_REVIEW");

  const listed = await service.listQuarantine(admin, organization.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.payloadBytes, body.length);
  assert.equal("payloadBase64" in (listed[0] ?? {}), false);
  await assert.rejects(() => service.listQuarantine(observer, organization.id),
    /CARRIER_WEBHOOK_REVIEW_FORBIDDEN/);

  const duplicate = await service.verifyAndQuarantine("test-carrier", body, headers);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.webhook.id, accepted.webhook.id);

  const conflictingBody = Buffer.from(JSON.stringify({ eventType: "cancelled" }));
  await assert.rejects(
    () => service.verifyAndQuarantine(
      "test-carrier", conflictingBody, signedHeaders("evt-001", conflictingBody)
    ),
    /CARRIER_WEBHOOK_REPLAY_CONFLICT/
  );

  const staleTimestamp = String(Math.floor(Date.now() / 1000) - 1000);
  await assert.rejects(
    () => service.verifyAndQuarantine(
      "test-carrier", body, signedHeaders("evt-stale", body, staleTimestamp)
    ),
    /CARRIER_WEBHOOK_TIMESTAMP_OUT_OF_WINDOW/
  );

  const invalidSignature = { ...signedHeaders("evt-bad-signature", body), signature: "sha256=" + "00".repeat(32) };
  await assert.rejects(
    () => service.verifyAndQuarantine("test-carrier", body, invalidSignature),
    /CARRIER_WEBHOOK_SIGNATURE_INVALID/
  );
  assert.equal((await service.listQuarantine(admin, organization.id)).length, 1,
    "unsigned or stale requests are not persisted to the tenant quarantine");

  const invalidJson = Buffer.from("{ definitely not json");
  const malformed = await service.verifyAndQuarantine(
    "test-carrier", invalidJson, signedHeaders("evt-invalid-json", invalidJson)
  );
  assert.equal(malformed.webhook.quarantineReason, "INVALID_JSON");
  assert.equal((await service.listQuarantine(admin, organization.id)).length, 2);

  const reviewed = await service.review(
    inspector, organization.id, accepted.webhook.id, "accepted_for_mapping", evidenceDigest
  );
  assert.equal(reviewed.status, "accepted_for_mapping");
  assert.equal(reviewed.authoritativeTimeline, "not_appended");
  await assert.rejects(
    () => service.review(inspector, organization.id, accepted.webhook.id, "rejected", evidenceDigest),
    /CARRIER_WEBHOOK_ALREADY_REVIEWED/
  );
  const rejected = await service.review(
    admin, organization.id, malformed.webhook.id, "rejected", evidenceDigest
  );
  assert.equal(rejected.status, "rejected");
  const audit = store.auditEvents().map((entry) => entry.eventType);
  assert.ok(audit.includes("carrier.webhook.quarantined"));
  assert.ok(audit.includes("carrier.webhook.review.accepted_for_mapping"));
  assert.ok(audit.includes("carrier.webhook.review.rejected"));
});

test("carrier webhook endpoint refuses unknown providers and malformed configuration", async () => {
  const store = new MemoryAgentStore();
  const service = serviceFor("00000000-0000-4000-8000-000000000001");
  const body = Buffer.from("{}");
  await assert.rejects(
    () => service.verifyAndQuarantine("unknown-provider", body, signedHeaders("evt-unknown", body)),
    /CARRIER_WEBHOOK_PROVIDER_NOT_CONFIGURED/
  );
  assert.throws(() => new CarrierWebhookService(store, {
    TOMAN_CARRIER_WEBHOOK_CONFIG_JSON: "{broken"
  } as NodeJS.ProcessEnv), /TOMAN_CARRIER_WEBHOOK_CONFIG_JSON_INVALID/);
});
