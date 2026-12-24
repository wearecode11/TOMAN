import { createHash, randomUUID } from "node:crypto";
import type { PendingApproval, Principal } from "./types.ts";
import type { AgentJob, AgentJobQueue } from "./jobs.ts";
import type { AgentStore } from "./store.ts";

export interface ActionExecutionContext {
  tenantId: string;
  ownerId: string;
  approvalId: string;
  idempotencyKey: string;
  signal: AbortSignal;
}

export type ActionIdempotencyLookup =
  | { state: "not_found" }
  | { state: "pending" }
  | { state: "completed"; result: unknown }
  | { state: "unknown" };

export interface ActionExecutor {
  readonly toolName: string;
  /**
   * A destination-enforced idempotency contract. Namespace identifies the
   * stable upstream account/operation scope and must never contain credentials.
   */
  readonly idempotency: {
    readonly strategy: "destination-enforced";
    readonly namespace: string;
    /** Guaranteed destination key retention, measured conservatively from dispatch. */
    readonly retentionMs: number;
  };
  /** Read-only reconciliation by the exact key that execute() will submit. */
  lookup(context: ActionExecutionContext): Promise<ActionIdempotencyLookup>;
  execute(input: Readonly<Record<string, unknown>>, context: ActionExecutionContext): Promise<unknown>;
}

export interface WorkflowExecutionBinding {
  workflowId: string;
  stepId: string;
  purpose?: "primary" | "compensation";
}

export interface ExecutionRetryPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

const DEFAULT_RETRY_POLICY: ExecutionRetryPolicy = {
  maxAttempts: 5,
  initialDelayMs: 1_000,
  maxDelayMs: 300_000
};

function validateRetryPolicy(policy: ExecutionRetryPolicy): void {
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1 || policy.maxAttempts > 10 ||
      !Number.isInteger(policy.initialDelayMs) || policy.initialDelayMs < 250 || policy.initialDelayMs > 60_000 ||
      !Number.isInteger(policy.maxDelayMs) || policy.maxDelayMs < policy.initialDelayMs || policy.maxDelayMs > 300_000) {
    throw new Error("INVALID_EXECUTION_RETRY_POLICY");
  }
}

function retryDelay(policy: ExecutionRetryPolicy, attempt: number): number {
  return Math.min(policy.maxDelayMs, policy.initialDelayMs * (2 ** Math.max(0, attempt - 1)));
}

interface ApprovedActionPayload {
  approvalId: string;
  approvalDigest: string;
  idempotencyNamespace: string;
  destinationIdempotencyKey: string;
  workflowBinding?: WorkflowExecutionBinding;
  retryPolicy: ExecutionRetryPolicy;
}

export class RetryableExecutionError extends Error {
  readonly code: string;
  constructor(code = "EXECUTOR_TEMPORARILY_UNAVAILABLE") {
    super(code);
    this.name = "RetryableExecutionError";
    this.code = code;
  }
}

export class PermanentExecutionError extends Error {
  readonly code: string;
  constructor(code = "EXECUTION_REJECTED") {
    super(code);
    this.name = "PermanentExecutionError";
    this.code = code;
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
}

function approvalDigest(approval: PendingApproval): string {
  return createHash("sha256").update(canonical({
    id: approval.id,
    tenantId: approval.tenantId,
    ownerId: approval.ownerId,
    toolName: approval.toolName,
    risk: approval.risk,
    input: approval.input,
    status: approval.status,
    decidedAt: approval.decidedAt ?? null,
    decisionBy: approval.decisionBy ?? null,
    expiresAt: approval.expiresAt,
    context: approval.context ?? null
  })).digest("hex");
}

function destinationIdempotencyKey(
  tenantId: string,
  ownerId: string,
  approval: PendingApproval,
  namespace: string
): string {
  return createHash("sha256").update(canonical({
    version: 1,
    namespace,
    tenantId,
    ownerId,
    approvalId: approval.id,
    toolName: approval.toolName
  })).digest("hex");
}

function safeExecutorError(error: unknown): string {
  const code = error instanceof RetryableExecutionError || error instanceof PermanentExecutionError
    ? error.code
    : "EXECUTOR_INTERNAL_ERROR";
  return /^[A-Z0-9_:-]{2,100}$/.test(code) ? code : "EXECUTOR_INTERNAL_ERROR";
}

/**
 * The gateway accepts only an existing, approved, owner-scoped approval record.
 * Adapter code is registered by the server, never supplied by a client or model.
 */
export class ExecutionGateway {
  private readonly executors = new Map<string, ActionExecutor>();

  constructor(
    private readonly store: AgentStore,
    private readonly queue: AgentJobQueue,
    executors: readonly ActionExecutor[] = [],
    private readonly workflowJobObserver?: (job: AgentJob) => Promise<void>
  ) {
    for (const executor of executors) {
      if (!/^[a-zA-Z0-9._:-]{3,100}$/.test(executor.toolName)) throw new Error("INVALID_EXECUTOR_TOOL_NAME");
      if (!executor.idempotency || executor.idempotency.strategy !== "destination-enforced" ||
          !/^[a-zA-Z0-9._:-]{3,100}$/.test(executor.idempotency.namespace) ||
          !Number.isSafeInteger(executor.idempotency.retentionMs) ||
          executor.idempotency.retentionMs < 5 * 60_000 ||
          typeof executor.lookup !== "function") {
        throw new Error("EXECUTOR_IDEMPOTENCY_NOT_VERIFIABLE");
      }
      if (this.executors.has(executor.toolName)) throw new Error("DUPLICATE_EXECUTOR_TOOL_NAME");
      this.executors.set(executor.toolName, executor);
    }
  }

  configuredExecutors(): string[] {
    return [...this.executors.keys()].sort();
  }

  async dispatch(
    actor: Principal,
    approvalId: string,
    workflowBinding?: WorkflowExecutionBinding,
    retryPolicy: ExecutionRetryPolicy = DEFAULT_RETRY_POLICY
  ): Promise<AgentJob<ApprovedActionPayload>> {
    if (!actor.scopes.includes("actions:execute")) throw new Error("INSUFFICIENT_SCOPE:actions:execute");
    const approval = await this.store.get<PendingApproval>(actor.tenantId, actor.subject, "approval", approvalId);
    if (!approval || approval.tenantId !== actor.tenantId || approval.ownerId !== actor.subject) {
      throw new Error("APPROVAL_NOT_FOUND");
    }
    if (approval.status !== "approved" || !approval.decidedAt || !approval.decisionBy) {
      throw new Error("APPROVAL_NOT_APPROVED");
    }
    if (Date.parse(approval.expiresAt) <= Date.now()) throw new Error("APPROVAL_EXPIRED_BEFORE_DISPATCH");
    const executor = this.executors.get(approval.toolName);
    if (!executor) throw new Error("EXECUTOR_NOT_CONFIGURED");
    if (workflowBinding?.purpose === "compensation") {
      const context = approval.context;
      if (!context || context.type !== "workflow_compensation" ||
          context.workflowId !== workflowBinding.workflowId || context.stepId !== workflowBinding.stepId) {
        throw new Error("COMPENSATION_APPROVAL_BINDING_MISMATCH");
      }
    }
    if (workflowBinding && (
      !/^[0-9a-f-]{36}$/i.test(workflowBinding.workflowId) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/.test(workflowBinding.stepId) ||
      (workflowBinding.purpose !== undefined &&
        workflowBinding.purpose !== "primary" && workflowBinding.purpose !== "compensation")
    )) throw new Error("INVALID_WORKFLOW_EXECUTION_BINDING");
    validateRetryPolicy(retryPolicy);
    const payload: ApprovedActionPayload = {
      approvalId,
      approvalDigest: approvalDigest(approval),
      idempotencyNamespace: executor.idempotency.namespace,
      destinationIdempotencyKey: destinationIdempotencyKey(
        actor.tenantId, actor.subject, approval, executor.idempotency.namespace
      ),
      retryPolicy: { ...retryPolicy },
      ...(workflowBinding ? { workflowBinding: structuredClone(workflowBinding) } : {})
    };
    const job = await this.queue.enqueue({
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      jobType: "approved_action",
      payload,
      idempotencyKey: approval.id,
      maxAttempts: retryPolicy.maxAttempts
    });
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "execution-gateway",
      eventType: "execution.job_dispatched",
      targetId: job.id,
      inputDigest: payload.approvalDigest,
      outcome: "pending",
      createdAt: new Date().toISOString()
    });
    return job;
  }

  async syncWorkflowJob(job: AgentJob): Promise<void> {
    const payload = job.payload as Partial<ApprovedActionPayload>;
    if (!payload.workflowBinding) return;
    if (!this.workflowJobObserver) throw new RetryableExecutionError("WORKFLOW_SYNC_UNAVAILABLE");
    try {
      await this.workflowJobObserver(job);
    } catch (error) {
      const code = error instanceof Error ? error.message : "WORKFLOW_SYNC_FAILED";
      if ([
        "WORKFLOW_NOT_FOUND",
        "WORKFLOW_EXECUTION_BINDING_INVALID",
        "WORKFLOW_EXECUTION_BINDING_MISMATCH",
        "WORKFLOW_STEP_ALREADY_BOUND_TO_ANOTHER_JOB",
        "WORKFLOW_NOT_ACTIVE_FOR_EXECUTION",
        "COMPENSATION_REQUIRES_CONFIRMED_SUCCESSFUL_EXECUTION",
        "COMPENSATION_APPROVAL_BINDING_MISMATCH"
      ].includes(code)) {
        throw new PermanentExecutionError(code);
      }
      throw new RetryableExecutionError("WORKFLOW_SYNC_TEMPORARILY_UNAVAILABLE");
    }
  }

  async getJob(actor: Principal, jobId: string): Promise<AgentJob<ApprovedActionPayload>> {
    if (!actor.scopes.includes("execution:read")) throw new Error("INSUFFICIENT_SCOPE:execution:read");
    const job = await this.queue.get<ApprovedActionPayload>(actor.tenantId, actor.subject, jobId);
    if (!job) throw new Error("EXECUTION_JOB_NOT_FOUND");
    return job;
  }

  async auditJob(job: AgentJob, eventType: string, outcome: "success" | "pending" | "failure"): Promise<void> {
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: job.tenantId,
      actorId: job.ownerId,
      agentId: "execution-worker",
      eventType,
      targetId: job.id,
      inputDigest: createHash("sha256").update(job.idempotencyKey).digest("hex"),
      outcome,
      createdAt: new Date().toISOString()
    });
  }

  async execute(job: AgentJob, signal: AbortSignal): Promise<unknown> {
    if (job.jobType !== "approved_action") throw new PermanentExecutionError("UNSUPPORTED_JOB_TYPE");
    const payload = job.payload as Partial<ApprovedActionPayload>;
    if (typeof payload.approvalId !== "string" || typeof payload.approvalDigest !== "string" ||
        typeof payload.idempotencyNamespace !== "string" ||
        typeof payload.destinationIdempotencyKey !== "string" ||
        !/^[0-9a-f]{64}$/.test(payload.destinationIdempotencyKey)) {
      throw new PermanentExecutionError("INVALID_APPROVED_ACTION_PAYLOAD");
    }
    const approval = await this.store.get<PendingApproval>(job.tenantId, job.ownerId, "approval", payload.approvalId);
    if (!approval || approval.status !== "approved" || !approval.decidedAt || !approval.decisionBy) {
      throw new PermanentExecutionError("APPROVAL_NO_LONGER_VALID");
    }
    if (Date.parse(approval.expiresAt) <= Date.now()) {
      throw new PermanentExecutionError("APPROVAL_EXPIRED_BEFORE_EXECUTION");
    }
    if (approvalDigest(approval) !== payload.approvalDigest) {
      throw new PermanentExecutionError("APPROVAL_PARAMETERS_CHANGED");
    }
    const executor = this.executors.get(approval.toolName);
    if (!executor) throw new PermanentExecutionError("EXECUTOR_NOT_CONFIGURED");
    const expectedDestinationKey = destinationIdempotencyKey(
      job.tenantId, job.ownerId, approval, executor.idempotency.namespace
    );
    if (payload.idempotencyNamespace !== executor.idempotency.namespace ||
        payload.destinationIdempotencyKey !== expectedDestinationKey) {
      throw new PermanentExecutionError("EXECUTOR_IDEMPOTENCY_NAMESPACE_CHANGED");
    }
    if (signal.aborted) throw new PermanentExecutionError("EXECUTION_CANCELLED");
    const context: ActionExecutionContext = {
      tenantId: job.tenantId,
      ownerId: job.ownerId,
      approvalId: approval.id,
      idempotencyKey: payload.destinationIdempotencyKey,
      signal
    };

    let destination: ActionIdempotencyLookup;
    try {
      destination = await executor.lookup(context);
    } catch {
      // A lookup outage must never be treated as proof that no side effect occurred.
      throw new RetryableExecutionError("DESTINATION_LOOKUP_UNAVAILABLE");
    }
    if (destination.state === "completed") return destination.result;
    if (destination.state === "pending") {
      throw new RetryableExecutionError("DESTINATION_OPERATION_PENDING");
    }
    if (destination.state === "unknown") {
      throw new PermanentExecutionError("DESTINATION_OUTCOME_UNKNOWN");
    }
    if (destination.state !== "not_found") {
      throw new PermanentExecutionError("DESTINATION_LOOKUP_INVALID");
    }
    if (Date.now() - Date.parse(job.createdAt) >= executor.idempotency.retentionMs) {
      throw new PermanentExecutionError("DESTINATION_IDEMPOTENCY_WINDOW_EXPIRED");
    }
    if (signal.aborted) throw new PermanentExecutionError("EXECUTION_CANCELLED");
    return executor.execute(Object.freeze(structuredClone(approval.input)), context);
  }
}

export interface WorkerConfig {
  workerId: string;
  leaseMs: number;
  pollIntervalMs: number;
}

export class AgentJobWorker {
  private readonly abort = new AbortController();
  private activeAbort: AbortController | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly queue: AgentJobQueue,
    private readonly gateway: ExecutionGateway,
    private readonly config: WorkerConfig
  ) {
    if (!config.workerId || config.workerId.length > 128) throw new Error("INVALID_WORKER_ID");
    if (config.leaseMs < 3_000 || config.leaseMs > 300_000) throw new Error("INVALID_WORKER_LEASE");
    if (config.pollIntervalMs < 100 || config.pollIntervalMs > 30_000) throw new Error("INVALID_WORKER_POLL_INTERVAL");
  }

  async processOnce(): Promise<boolean> {
    const job = await this.queue.claim(this.config.workerId, this.config.leaseMs);
    if (!job) return false;
    const controller = new AbortController();
    this.activeAbort = controller;
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      void this.queue.heartbeat(job.id, this.config.workerId, this.config.leaseMs)
        .then((ok) => {
          if (!ok) {
            leaseLost = true;
            controller.abort(new Error("JOB_LEASE_LOST"));
          }
        })
        .catch(() => {
          leaseLost = true;
          controller.abort(new Error("JOB_HEARTBEAT_FAILED"));
        });
    }, Math.max(1_000, Math.floor(this.config.leaseMs / 3)));

    try {
      // Persist the workflow/job link before any external side effect is attempted.
      await this.gateway.syncWorkflowJob(job);
      const result = await this.gateway.execute(job, controller.signal);
      if (leaseLost || controller.signal.aborted) throw new PermanentExecutionError("JOB_LEASE_LOST");
      await this.queue.complete(job.id, this.config.workerId, result);
      const completed = await this.queue.get(job.tenantId, job.ownerId, job.id);
      if (completed) await this.gateway.syncWorkflowJob(completed);
      await this.gateway.auditJob(job, "execution.job_succeeded", "success");
    } catch (error) {
      if (leaseLost || (controller.signal.aborted && controller.signal.reason instanceof Error && controller.signal.reason.message === "WORKER_SHUTDOWN")) return true;
      const latest = await this.queue.get(job.tenantId, job.ownerId, job.id).catch(() => undefined);
      if (latest && ["succeeded", "failed", "dead"].includes(latest.status)) {
        // Queue state is authoritative. A failed workflow projection is repaired
        // by the next workflow read; never try to mutate a job whose lease is gone.
        await this.gateway.syncWorkflowJob(latest).catch(() => undefined);
        return true;
      }
      const code = safeExecutorError(error);
      if (error instanceof RetryableExecutionError) {
        const payloadPolicy = (job.payload as Partial<ApprovedActionPayload>).retryPolicy ?? DEFAULT_RETRY_POLICY;
        try {
          validateRetryPolicy(payloadPolicy);
        } catch {
          await this.queue.fail(job.id, this.config.workerId, "INVALID_EXECUTION_RETRY_POLICY");
          const failed = await this.queue.get(job.tenantId, job.ownerId, job.id);
          if (failed) await this.gateway.syncWorkflowJob(failed).catch(() => undefined);
          await this.gateway.auditJob(job, "execution.job_failed", "failure");
          return true;
        }
        const delay = retryDelay(payloadPolicy, job.attempts);
        await this.queue.retry(job.id, this.config.workerId, code, delay);
        const retried = await this.queue.get(job.tenantId, job.ownerId, job.id);
        if (retried) await this.gateway.syncWorkflowJob(retried).catch(() => undefined);
        await this.gateway.auditJob(job, "execution.job_retry_scheduled", "pending");
      } else {
        await this.queue.fail(job.id, this.config.workerId, code);
        const failed = await this.queue.get(job.tenantId, job.ownerId, job.id);
        if (failed) await this.gateway.syncWorkflowJob(failed).catch(() => undefined);
        await this.gateway.auditJob(job, "execution.job_failed", "failure");
      }
    } finally {
      clearInterval(heartbeat);
      if (this.activeAbort === controller) this.activeAbort = undefined;
    }
    return true;
  }

  start(): void {
    if (this.running) return;
    this.running = this.loop().finally(() => { this.running = undefined; });
  }

  private async loop(): Promise<void> {
    while (!this.abort.signal.aborted) {
      try {
        const processed = await this.processOnce();
        if (!processed) await this.wait(this.config.pollIntervalMs);
      } catch {
        await this.wait(Math.min(5_000, this.config.pollIntervalMs * 2));
      }
    }
  }

  private wait(ms: number): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const timer = setTimeout(() => {
        this.abort.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      this.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async close(): Promise<void> {
    this.abort.abort();
    this.activeAbort?.abort(new Error("WORKER_SHUTDOWN"));
    await this.running?.catch(() => undefined);
  }
}

export class AgentWorkerPool {
  private readonly workers: AgentJobWorker[];

  constructor(queue: AgentJobQueue, gateway: ExecutionGateway, concurrency: number, leaseMs = 30_000, pollIntervalMs = 1_000) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("INVALID_WORKER_CONCURRENCY");
    this.workers = Array.from({ length: concurrency }, (_, index) => new AgentJobWorker(queue, gateway, {
      workerId: "toman-agent-" + randomUUID() + "-" + index,
      leaseMs,
      pollIntervalMs
    }));
  }

  start(): void { for (const worker of this.workers) worker.start(); }
  async close(): Promise<void> { await Promise.all(this.workers.map((worker) => worker.close())); }
}
