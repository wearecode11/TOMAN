import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ClientFactory,
  ClientFactoryOptions,
  JsonRpcTransportFactory
} from "@a2a-js/sdk/client";
import { Role, type SendMessageRequest } from "@a2a-js/sdk";
import type { AgentStore } from "./store.ts";
import type { Principal } from "./types.ts";

const remoteAgentSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._-]{3,80}$/),
  tenantId: z.string().min(1).max(128),
  name: z.string().min(2).max(160),
  baseUrl: z.string().url(),
  tokenEnv: z.string().regex(/^AGENT_REMOTE_A2A_TOKEN_[A-Z0-9_]{2,80}$/),
  enabled: z.boolean().default(true),
  allowedSkills: z.array(z.string().min(1).max(128)).max(50).default([])
}).superRefine((entry, context) => {
  const url = new URL(entry.baseUrl);
  if (url.username || url.password || url.hash) {
    context.addIssue({ code: "custom", message: "A2A URL must not include credentials or a fragment" });
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    context.addIssue({ code: "custom", message: "A2A endpoints must use HTTPS except local development" });
  }
});

type RemoteAgent = z.infer<typeof remoteAgentSchema>;

export interface RemoteAgentSummary {
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  allowedSkills: string[];
}

export interface DelegationResult {
  integrationId: string;
  remoteAgentName: string;
  remoteTaskId: string;
  remoteContextId: string;
  state: string;
  outputText: string[];
  trust: "untrusted_external_agent_content";
  sharingConsent: "explicitly_confirmed";
}

function collectText(result: unknown): string[] {
  if (!result || typeof result !== "object") return [];
  if ("messageId" in result && "parts" in result) {
    const parts = (result as { parts?: Array<{ content?: { $case?: string; value?: string } }> }).parts ?? [];
    return parts.flatMap((part) => part.content?.$case === "text" && typeof part.content.value === "string" ? [part.content.value] : []);
  }
  const record = result as {
    artifacts?: Array<{ parts?: Array<{ content?: { $case?: string; value?: string } }> }>;
    history?: Array<{ parts?: Array<{ content?: { $case?: string; value?: string } }> }>;
  };
  const collections = [...(record.artifacts ?? []), ...(record.history ?? [])];
  return collections.flatMap((item) => (item.parts ?? []).flatMap((part) =>
    part.content?.$case === "text" && typeof part.content.value === "string" ? [part.content.value] : []
  ));
}

function stateName(result: unknown): string {
  if (!result || typeof result !== "object" || !("status" in result)) return "message";
  const status = (result as { status?: { state?: unknown } }).status;
  return status && typeof status.state === "number" ? String(status.state) : "unknown";
}

export class RemoteA2AService {
  private readonly agents: RemoteAgent[];

  constructor(
    rawRegistry: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly store: AgentStore
  ) {
    if (!rawRegistry.trim()) {
      this.agents = [];
      return;
    }
    const decoded: unknown = JSON.parse(rawRegistry);
    if (!Array.isArray(decoded)) throw new Error("AGENT_REMOTE_A2A_REGISTRY_JSON must be a JSON array");
    const parsed = decoded.map((entry) => remoteAgentSchema.parse(entry));
    const unique = new Set<string>();
    for (const agent of parsed) {
      const key = `${agent.tenantId}:${agent.id}`;
      if (unique.has(key)) throw new Error(`Duplicate remote A2A agent: ${key}`);
      unique.add(key);
    }
    this.agents = parsed;
  }

  list(actor: Principal): RemoteAgentSummary[] {
    return this.agents
      .filter((agent) => agent.tenantId === actor.tenantId)
      .map(({ id, name, baseUrl, enabled, allowedSkills }) => ({ id, name, baseUrl, enabled, allowedSkills }));
  }

  async delegate(
    actor: Principal,
    input: {
      integrationId: string;
      task: string;
      confirmExternalDataSharing: boolean;
      skillId?: string;
    }
  ): Promise<DelegationResult> {
    if (!actor.scopes.includes("a2a:delegate")) throw new Error("INSUFFICIENT_SCOPE:a2a:delegate");
    if (input.confirmExternalDataSharing !== true) throw new Error("A2A_EXTERNAL_SHARING_CONSENT_REQUIRED");
    if (input.task.trim().length < 2 || input.task.length > 12_000) throw new Error("INVALID_A2A_TASK_LENGTH");

    const agent = this.agents.find((candidate) =>
      candidate.id === input.integrationId && candidate.tenantId === actor.tenantId && candidate.enabled
    );
    if (!agent) throw new Error("REMOTE_A2A_AGENT_NOT_FOUND_OR_DISABLED");
    if (input.skillId && !agent.allowedSkills.includes(input.skillId)) {
      throw new Error("REMOTE_A2A_SKILL_NOT_ALLOWLISTED");
    }

    const token = this.env[agent.tokenEnv] ?? "";
    if (!token) throw new Error("REMOTE_A2A_TOKEN_NOT_CONFIGURED");

    const expectedOrigin = new URL(agent.baseUrl).origin;
    const authenticatedFetch: typeof fetch = async (request, init = {}) => {
      const requestUrl = request instanceof Request ? request.url : String(request);
      if (new URL(requestUrl).origin !== expectedOrigin) {
        throw new Error("REMOTE_A2A_CROSS_ORIGIN_REQUEST_BLOCKED");
      }
      const headers = new Headers(request instanceof Request ? request.headers : undefined);
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      headers.set("authorization", `Bearer ${token}`);
      return fetch(request, { ...init, headers, redirect: "error" });
    };

    const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl: authenticatedFetch })]
    }));
    const client = await factory.createFromUrl(agent.baseUrl);
    try {
      const remoteCard = await client.getAgentCard();
      const selectedSkill = input.skillId
        ? remoteCard.skills.find((skill) => skill.id === input.skillId)
        : undefined;
      if (input.skillId && !selectedSkill) throw new Error("REMOTE_A2A_SKILL_NOT_PUBLISHED");
      const delegatedText = input.skillId
        ? `Requested published skill: ${selectedSkill!.name} (id: ${selectedSkill!.id})\\n\\n${input.task}`
        : input.task;
      const message: SendMessageRequest = {
        tenant: "",
        metadata: {},
        message: {
          messageId: randomUUID(),
          role: Role.ROLE_USER,
          parts: [{
            content: { $case: "text", value: delegatedText },
            metadata: undefined,
            filename: "",
            mediaType: "text/plain"
          }],
          taskId: "",
          contextId: "",
          extensions: [],
          metadata: {},
          referenceTaskIds: []
        },
        configuration: undefined
      };
      const result = await client.sendMessage(message);
      const remoteTaskId = "id" in result ? result.id : result.messageId;
      const remoteContextId = "contextId" in result ? result.contextId : "";
      const outputText = collectText(result);
      const digest = createHash("sha256").update(JSON.stringify({
        integrationId: agent.id,
        skillId: input.skillId ?? null,
        task: input.task
      })).digest("hex");
      await this.store.appendAudit({
        id: randomUUID(),
        tenantId: actor.tenantId,
        actorId: actor.subject,
        agentId: "remote-a2a",
        eventType: "a2a.remote_task.delegated",
        targetId: `${agent.id}:${remoteTaskId}`,
        inputDigest: digest,
        outcome: "success",
        createdAt: new Date().toISOString()
      });
      return {
        integrationId: agent.id,
        remoteAgentName: agent.name,
        remoteTaskId,
        remoteContextId,
        state: stateName(result),
        outputText,
        trust: "untrusted_external_agent_content",
        sharingConsent: "explicitly_confirmed"
      };
    } finally {
      await client.transport.close().catch(() => undefined);
    }
  }
}

export function createRemoteA2AService(env: NodeJS.ProcessEnv, store: AgentStore): RemoteA2AService {
  return new RemoteA2AService(env.AGENT_REMOTE_A2A_REGISTRY_JSON ?? "", env, store);
}
