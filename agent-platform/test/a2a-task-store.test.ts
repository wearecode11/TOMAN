import test from "node:test";
import assert from "node:assert/strict";
import { TaskState, type Task, type ListTasksRequest } from "@a2a-js/sdk";
import { ServerCallContext, type User } from "@a2a-js/sdk/server";
import { AgentStoreA2ATaskStore } from "../src/a2a-task-store.ts";
import { MemoryAgentStore } from "../src/store.ts";

function context(tenantId: string, subject: string, requestTenant = ""): ServerCallContext {
  const user = {
    isAuthenticated: true,
    userName: subject,
    principal: { tenantId }
  } as unknown as User;
  return new ServerCallContext({ tenant: requestTenant, user });
}

function task(id: string, contextId: string, timestamp: string, state = TaskState.TASK_STATE_COMPLETED): Task {
  return {
    id,
    contextId,
    status: { state, timestamp },
    artifacts: [{ artifactId: `artifact-${id}`, name: "result", parts: [] }],
    history: [],
    timeline: [],
    metadata: {}
  } as unknown as Task;
}

test("A2A TaskStore persists tasks and isolates by tenant and user", async () => {
  const store = new AgentStoreA2ATaskStore(new MemoryAgentStore());
  await store.save(task("task-a", "context-a", "2026-12-24T10:00:00.000Z"), context("tenant-a", "user-1"));
  await store.save(task("task-b", "context-b", "2026-12-24T11:00:00.000Z"), context("tenant-b", "user-1"));
  await store.save(task("task-c", "context-c", "2026-12-24T12:00:00.000Z"), context("tenant-a", "user-2"));

  assert.equal((await store.load("task-a", context("tenant-a", "user-1")))?.id, "task-a");
  assert.equal(await store.load("task-b", context("tenant-a", "user-1")), undefined);
  assert.equal(await store.load("task-c", context("tenant-a", "user-1")), undefined);
});

test("A2A TaskStore filters, paginates and honors includeArtifacts", async () => {
  const store = new AgentStoreA2ATaskStore(new MemoryAgentStore());
  const actor = context("tenant-pages", "user-pages");
  await store.save(task("task-1", "same-context", "2026-12-24T10:00:00.000Z"), actor);
  await store.save(task("task-2", "same-context", "2026-12-24T11:00:00.000Z"), actor);
  await store.save(task("task-3", "other-context", "2026-12-24T12:00:00.000Z", TaskState.TASK_STATE_FAILED), actor);

  const first = await store.list({
    contextId: "same-context",
    pageSize: 1,
    includeArtifacts: false
  } as ListTasksRequest, actor);
  assert.equal(first.totalSize, 2);
  assert.equal(first.tasks.length, 1);
  assert.equal(first.tasks[0]?.id, "task-2");
  assert.equal(first.tasks[0]?.artifacts.length, 0);
  assert.ok(first.nextPageToken);

  const second = await store.list({
    contextId: "same-context",
    pageSize: 1,
    pageToken: first.nextPageToken,
    includeArtifacts: true
  } as ListTasksRequest, actor);
  assert.equal(second.tasks.length, 1);
  assert.equal(second.tasks[0]?.id, "task-1");
  assert.equal(second.tasks[0]?.artifacts.length, 1);
  assert.equal(second.nextPageToken, "");

  const failed = await store.list({
    status: TaskState.TASK_STATE_FAILED,
    pageSize: 10
  } as ListTasksRequest, actor);
  assert.equal(failed.totalSize, 1);
  assert.equal(failed.tasks[0]?.id, "task-3");
});

test("A2A TaskStore rejects malformed page cursors", async () => {
  const store = new AgentStoreA2ATaskStore(new MemoryAgentStore());
  await assert.rejects(() => store.list({
    pageToken: "not-a-page-token"
  } as ListTasksRequest, context("tenant", "user")), /INVALID_A2A_PAGE_TOKEN/);
});


test("A2A request tenant cannot override the authenticated tenant claim", async () => {
  const store = new AgentStoreA2ATaskStore(new MemoryAgentStore());
  await store.save(task("tenant-bound-task", "ctx", "2026-12-24T10:00:00.000Z"), context("tenant-real", "user-real", "tenant-attacker"));
  assert.equal((await store.load("tenant-bound-task", context("tenant-real", "user-real", "tenant-attacker")))?.id, "tenant-bound-task");
  assert.equal(await store.load("tenant-bound-task", context("tenant-attacker", "user-real", "tenant-attacker")), undefined);
});
