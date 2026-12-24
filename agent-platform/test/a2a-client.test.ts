import test from "node:test";
import assert from "node:assert/strict";
import { TaskState } from "@a2a-js/sdk";
import { RemoteA2AService } from "../src/a2a-client.ts";
import { MemoryAgentStore } from "../src/store.ts";
import type { Principal } from "../src/types.ts";

const actor: Principal = {
  subject: "user-1",
  tenantId: "tenant-a",
  scopes: ["a2a:read", "a2a:delegate", "a2a:cancel"],
  roles: ["user"]
};

const entry = {
  id: "partner-agent",
  tenantId: "tenant-a",
  name: "Partner Agent",
  baseUrl: "https://agent.example.com",
  tokenEnv: "AGENT_REMOTE_A2A_TOKEN_PARTNER",
  enabled: true,
  allowedSkills: ["contract-review"]
};

function testMandate(maxOutputCharacters = 5_000) {
  return {
    purpose: "Review a draft and identify risks",
    dataClasses: ["business_confidential" as const],
    allowedOutputs: ["analysis" as const, "draft" as const],
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    maxOutputCharacters
  };
}

function remoteTask(state: number, output: string) {
  return {
    id: "remote-task-1",
    contextId: "remote-context-1",
    status: { state, timestamp: new Date().toISOString(), message: undefined },
    artifacts: [{
      artifactId: "artifact-1",
      parts: [{ content: { $case: "text" as const, value: output } }]
    }],
    history: []
  };
}

test("remote A2A agent registry is tenant-scoped and does not expose token references", () => {
  const service = new RemoteA2AService(JSON.stringify([
    entry,
    { ...entry, id: "other-agent", tenantId: "tenant-b", name: "Other Tenant Agent" }
  ]), {}, new MemoryAgentStore());
  const listed = service.list(actor);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, "partner-agent");
  assert.equal(JSON.stringify(listed).includes("tokenEnv"), false);
  assert.equal(service.list({ ...actor, tenantId: "tenant-b" })[0]?.id, "other-agent");
});

test("remote A2A registry rejects duplicate IDs within a tenant", () => {
  assert.throws(() => new RemoteA2AService(JSON.stringify([
    entry, { ...entry, name: "Duplicate" }
  ]), {}, new MemoryAgentStore()), /Duplicate remote A2A agent/);
});

test("remote A2A registry requires HTTPS outside localhost", () => {
  assert.throws(() => new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "http://agent.example.com" }
  ]), {}, new MemoryAgentStore()), /must use HTTPS/);
});

test("remote A2A registry rejects embedded credentials and URL fragments", () => {
  assert.throws(() => new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "https://user:pass@agent.example.com" }
  ]), {}, new MemoryAgentStore()), /must not include credentials/);
  assert.throws(() => new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "https://agent.example.com#frag" }
  ]), {}, new MemoryAgentStore()), /must not include credentials/);
});

test("delegation requires explicit sharing consent and a dedicated scope before any network call", async () => {
  let factoryCalls = 0;
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret"
  }, new MemoryAgentStore(), async () => {
    factoryCalls += 1;
    throw new Error("NETWORK_SHOULD_NOT_RUN");
  });
  await assert.rejects(() => service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: false
  }), /A2A_EXTERNAL_SHARING_CONSENT_REQUIRED/);
  await assert.rejects(() => service.delegate({ ...actor, scopes: [] }, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate: testMandate()
  }), /INSUFFICIENT_SCOPE:a2a:delegate/);
  assert.equal(factoryCalls, 0);
});

test("remote A2A delegation rejects integrations outside the actor tenant", async () => {
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret"
  }, new MemoryAgentStore(), async () => {
    throw new Error("NETWORK_SHOULD_NOT_RUN");
  });
  await assert.rejects(() => service.delegate({ ...actor, tenantId: "tenant-b" }, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate: testMandate()
  }), /REMOTE_A2A_AGENT_NOT_FOUND_OR_DISABLED/);
});

test("remote A2A registry accepts localhost endpoints for local testing", () => {
  const service = new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "http://127.0.0.1:41241" }
  ]), {}, new MemoryAgentStore());
  assert.equal(service.list(actor).length, 1);
});

test("remote A2A status responses cannot overwrite a delegation with a different task ID", async () => {
  const store = new MemoryAgentStore();
  const client = {
    getAgentCard: async () => ({ skills: [{ id: "contract-review", name: "Contract review" }] }),
    sendMessage: async () => remoteTask(TaskState.TASK_STATE_SUBMITTED, "Task accepted."),
    getTask: async () => ({ ...remoteTask(TaskState.TASK_STATE_COMPLETED, "Wrong task."), id: "attacker-task" }),
    cancelTask: async () => ({ ...remoteTask(TaskState.TASK_STATE_CANCELED, "Wrong task."), id: "attacker-task" })
  };
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret"
  }, store, async () => client);
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate: testMandate()
  });
  await assert.rejects(() => service.refreshTask(actor, delegated.id), /REMOTE_A2A_TASK_ID_MISMATCH/);
  const unchanged = await service.getTask(actor, delegated.id);
  assert.equal(unchanged.stateCategory, "submitted");
  await assert.rejects(() => service.cancelTask(actor, delegated.id, true), /REMOTE_A2A_TASK_ID_MISMATCH/);
  assert.equal((await service.getTask(actor, delegated.id)).stateCategory, "submitted");
});

test("delegated A2A tasks persist, refresh and cancel with owner and consent controls", async () => {
  const store = new MemoryAgentStore();
  let current = remoteTask(TaskState.TASK_STATE_WORKING, "Agent is reviewing.");
  let sent = 0;
  let canceled = 0;
  const client = {
    getAgentCard: async () => ({ skills: [{ id: "contract-review", name: "Contract review" }] }),
    sendMessage: async () => {
      sent += 1;
      return remoteTask(TaskState.TASK_STATE_SUBMITTED, "Task accepted.");
    },
    getTask: async ({ id, tenant }: { id: string; tenant: string }) => {
      assert.equal(id, "remote-task-1");
      assert.equal(tenant, "");
      return current;
    },
    cancelTask: async ({ id, tenant }: { id: string; tenant: string }) => {
      assert.equal(id, "remote-task-1");
      assert.equal(tenant, "");
      canceled += 1;
      current = remoteTask(TaskState.TASK_STATE_CANCELED, "Cancellation accepted.");
      return current;
    }
  };
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret"
  }, store, async () => client);

  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    skillId: "contract-review",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate: testMandate()
  });
  assert.equal(sent, 1);
  assert.equal(delegated.resourceType, "task");
  assert.equal(delegated.stateCategory, "submitted");
  assert.equal(delegated.trust, "untrusted_external_agent_content");

  const persisted = await store.get<Record<string, unknown>>(
    actor.tenantId, actor.subject, "remote-a2a-delegation", delegated.id
  );
  assert.ok(persisted);
  assert.equal("task" in persisted, false, "raw user prompt must not be persisted in the delegation record");
  assert.equal(typeof persisted.taskDigest, "string");
  assert.equal((await service.listTasks(actor)).tasks.length, 1);
  assert.equal((await service.getTask(actor, delegated.id)).id, delegated.id);

  await assert.rejects(
    () => service.getTask({ ...actor, subject: "another-user" }, delegated.id),
    /REMOTE_A2A_DELEGATION_NOT_FOUND/
  );

  const refreshed = await service.refreshTask(actor, delegated.id);
  assert.equal(refreshed.stateCategory, "working");
  assert.equal(refreshed.outputText[0], "Agent is reviewing.");
  assert.ok(refreshed.lastSyncedAt);

  await assert.rejects(
    () => service.cancelTask({ ...actor, scopes: ["a2a:read"] }, delegated.id, true),
    /INSUFFICIENT_SCOPE:a2a:cancel/
  );
  await assert.rejects(
    () => service.cancelTask(actor, delegated.id, false),
    /A2A_REMOTE_CANCELLATION_CONFIRMATION_REQUIRED/
  );
  const canceledTask = await service.cancelTask(actor, delegated.id, true);
  assert.equal(canceled, 1);
  assert.equal(canceledTask.stateCategory, "canceled");
  await assert.rejects(
    () => service.cancelTask(actor, delegated.id, true),
    /REMOTE_A2A_TASK_NOT_CANCELLABLE/
  );
});
