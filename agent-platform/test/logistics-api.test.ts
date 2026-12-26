import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createAgentPlatform } from "../src/server.ts";

async function startRuntime(scopes = "logistics:read logistics:write") {
  const runtime = await createAgentPlatform({
    NODE_ENV: "test",
    AGENT_DEV_BEARER_TOKEN: "logistics-test-token",
    AGENT_DEV_TENANT_ID: "tenant-logistics",
    AGENT_DEV_SUBJECT: "owner-logistics",
    AGENT_DEV_SCOPES: scopes,
    AGENT_WORKER_ENABLED: "false"
  } as NodeJS.ProcessEnv);
  const server: Server = runtime.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address() as AddressInfo;
  return {
    runtime,
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      await runtime.close();
    }
  };
}

async function request(baseUrl: string, path: string, method = "GET", body?: unknown, token = "logistics-test-token") {
  return fetch(baseUrl + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

test("shipment REST API enforces authentication, scopes, ownership, validation and idempotency", async () => {
  const app = await startRuntime();
  try {
    const shipmentId = "d7d86f4e-c9f4-4a1c-9e3c-54e33c3d4f12";
    const unauthorized = await fetch(app.baseUrl + `/v1/shipments/${shipmentId}`);
    assert.equal(unauthorized.status, 401);

    const created = await request(app.baseUrl, "/v1/shipments", "POST", { id: shipmentId });
    assert.equal(created.status, 201);
    assert.equal((await created.json() as { shipment: { status: string } }).shipment.status, "quoted");

    const duplicateCreate = await request(app.baseUrl, "/v1/shipments", "POST", { id: shipmentId });
    assert.equal(duplicateCreate.status, 409);

    const read = await request(app.baseUrl, `/v1/shipments/${shipmentId}`);
    assert.equal(read.status, 200);
    assert.equal((await read.json() as { shipment: { shipmentId: string } }).shipment.shipmentId, shipmentId);

    const invalidCoordinates = await request(app.baseUrl, `/v1/shipments/${shipmentId}/events`, "POST", {
      sourceEventId: "book-1", eventType: "shipment.booked", occurredAt: "2026-12-25T08:00:00.000Z",
      latitude: 47.3769
    });
    assert.equal(invalidCoordinates.status, 422);

    const bookedEvent = {
      sourceEventId: "book-1",
      eventType: "shipment.booked",
      status: "booked",
      occurredAt: "2026-12-25T08:00:00.000Z"
    };
    const booked = await request(app.baseUrl, `/v1/shipments/${shipmentId}/events`, "POST", bookedEvent);
    assert.equal(booked.status, 201);
    assert.equal((await booked.json() as { outcome: string }).outcome, "appended");

    const replay = await request(app.baseUrl, `/v1/shipments/${shipmentId}/events`, "POST", bookedEvent);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { outcome: string }).outcome, "duplicate");

    const invalidTransition = await request(app.baseUrl, `/v1/shipments/${shipmentId}/events`, "POST", {
      sourceEventId: "transit-too-early",
      eventType: "shipment.in_transit",
      status: "in_transit",
      occurredAt: "2026-12-25T08:01:00.000Z"
    });
    assert.equal(invalidTransition.status, 422);

    const finalRead = await request(app.baseUrl, `/v1/shipments/${shipmentId}`);
    const snapshot = (await finalRead.json() as { shipment: { status: string; events: unknown[] } }).shipment;
    assert.equal(snapshot.status, "booked");
    assert.equal(snapshot.events.length, 1);

    await app.runtime.store.put("tenant-logistics", "different-owner", "shipment-tracking", shipmentId, {
      shipmentId, status: "quoted", events: []
    });
    const foreignOwnerRead = await request(app.baseUrl, `/v1/shipments/${shipmentId}`);
    assert.equal(foreignOwnerRead.status, 200);
    assert.equal((await foreignOwnerRead.json() as { shipment: { status: string } }).shipment.status, "booked",
      "the API must resolve the authenticated owner's record, not another owner's record");
    const foreignTenantId = "tenant-other";
    await app.runtime.store.put(foreignTenantId, "owner-logistics", "shipment-tracking", shipmentId, {
      shipmentId, status: "quoted", events: []
    });
    const isolatedRead = await request(app.baseUrl, `/v1/shipments/${shipmentId}`);
    assert.equal(isolatedRead.status, 200);
    assert.equal((await isolatedRead.json() as { shipment: { status: string } }).shipment.status, "booked",
      "the API must resolve the authenticated tenant's record, not another tenant's record");
  } finally {
    await app.close();
  }
});

test("shipment routes enforce independent read and write scopes", async () => {
  const app = await startRuntime("logistics:read");
  try {
    await app.runtime.store.put("tenant-logistics", "owner-logistics", "shipment-tracking", "scope-test", {
      shipmentId: "scope-test", status: "quoted", events: []
    });
    const read = await request(app.baseUrl, "/v1/shipments/scope-test");
    assert.equal(read.status, 200);
    const write = await request(app.baseUrl, "/v1/shipments", "POST", {});
    assert.equal(write.status, 403);
  } finally {
    await app.close();
  }
});
