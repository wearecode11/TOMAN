import { TaskState, type ListTasksRequest, type ListTasksResponse, type Task } from "@a2a-js/sdk";
import type { ServerCallContext, TaskStore } from "@a2a-js/sdk/server";
import type { AgentStore } from "./store.ts";

function scopeOf(context: ServerCallContext): { tenant: string; owner: string } {
  const principal = (context.user as { principal?: { tenantId?: string } } | undefined)?.principal;
  const tenant = context.tenant?.trim() || principal?.tenantId || "default";
  const owner = context.user?.userName ?? "unknown";
  return { tenant, owner };
}

function timestamp(task: Task): number {
  const value = task.status?.timestamp;
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function encodeCursor(task: Task): string {
  return Buffer.from(JSON.stringify({
    timestamp: task.status?.timestamp ?? "",
    id: task.id
  }), "utf8").toString("base64url");
}

function decodeCursor(token: string): { timestamp: string; id: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (!value || typeof value !== "object") throw new Error("invalid");
    const cursor = value as { timestamp?: unknown; id?: unknown };
    if (typeof cursor.timestamp !== "string" || typeof cursor.id !== "string") throw new Error("invalid");
    return { timestamp: cursor.timestamp, id: cursor.id };
  } catch {
    throw new Error("INVALID_A2A_PAGE_TOKEN");
  }
}

/** Durable tenant/owner-scoped A2A TaskStore backed by the AgentStore adapter. */
export class AgentStoreA2ATaskStore implements TaskStore {
  constructor(private readonly store: AgentStore) {}

  async save(task: Task, context: ServerCallContext): Promise<void> {
    const scope = scopeOf(context);
    await this.store.put(scope.tenant, scope.owner, "a2a-task", task.id, task);
  }

  async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
    const scope = scopeOf(context);
    return this.store.get<Task>(scope.tenant, scope.owner, "a2a-task", taskId);
  }

  async list(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    const scope = scopeOf(context);
    const all = await this.store.list<Task>(scope.tenant, scope.owner, "a2a-task");
    let tasks = all.filter((task) => {
      if (params.contextId && task.contextId !== params.contextId) return false;
      if (params.status !== undefined && params.status !== TaskState.TASK_STATE_UNSPECIFIED && task.status?.state !== params.status) return false;
      if (params.statusTimestampAfter) {
        const after = Date.parse(params.statusTimestampAfter);
        if (!Number.isNaN(after) && timestamp(task) <= after) return false;
      }
      return true;
    });

    tasks.sort((a, b) => timestamp(b) - timestamp(a) || b.id.localeCompare(a.id));
    const totalSize = tasks.length;

    if (params.pageToken) {
      const cursor = decodeCursor(params.pageToken);
      const cursorIndex = tasks.findIndex((task) =>
        (task.status?.timestamp ?? "") === cursor.timestamp && task.id === cursor.id
      );
      tasks = cursorIndex >= 0 ? tasks.slice(cursorIndex + 1) : [];
    }

    const pageSize = Math.max(1, Math.min(params.pageSize ?? 50, 100));
    const page = tasks.slice(0, pageSize);
    const hasMore = tasks.length > page.length;
    const returned = page.map((task) => {
      const copy = structuredClone(task);
      if (!params.includeArtifacts) copy.artifacts = [];
      if (params.historyLength !== undefined && params.historyLength >= 0) {
        copy.history = params.historyLength === 0 ? [] : copy.history.slice(-params.historyLength);
      }
      if (params.timelineLength !== undefined && params.timelineLength >= 0) {
        copy.timeline = params.timelineLength === 0 ? [] : (copy.timeline ?? []).slice(-params.timelineLength);
      }
      return copy;
    });

    return {
      tasks: returned,
      nextPageToken: hasMore && page.length ? encodeCursor(page[page.length - 1]!) : "",
      pageSize,
      totalSize
    };
  }
}
