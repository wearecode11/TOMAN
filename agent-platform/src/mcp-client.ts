import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { AgentStore } from "./store.ts";
import type { Principal } from "./types.ts";

const integrationSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._-]{3,80}$/),
  tenantId: z.string().min(1).max(128),
  name: z.string().min(2).max(160),
  url: z.string().url(),
  tokenEnv: z.string().regex(/^AGENT_REMOTE_MCP_TOKEN_[A-Z0-9_]{2,80}$/),
  allowedTools: z.array(z.string().min(1).max(128)).min(1).max(100),
  enabled: z.boolean().default(true)
}).superRefine((entry, context) => {
  const url = new URL(entry.url);
  if (url.username || url.password || url.hash) {
    context.addIssue({ code: "custom", message: "MCP endpoint URL must not include credentials or a fragment" });
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    context.addIssue({ code: "custom", message: "MCP endpoints must use HTTPS except local development" });
  }
});

export type RemoteMcpIntegration = z.infer<typeof integrationSchema>;
export interface McpToolSummary {
  name: string;
  description: string;
  inputSchema: unknown;
  readOnly: boolean;
  destructive: boolean;
}

export class RemoteMcpService {
  private readonly integrations: RemoteMcpIntegration[];

  constructor(
    rawRegistry: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly store: AgentStore
  ) {
    if (!rawRegistry.trim()) {
      this.integrations = [];
      return;
    }
    const decoded: unknown = JSON.parse(rawRegistry);
    if (!Array.isArray(decoded)) throw new Error("AGENT_REMOTE_MCP_REGISTRY_JSON must be a JSON array");
    const parsed = decoded.map((entry) => integrationSchema.parse(entry));
    const unique = new Set<string>();
    for (const entry of parsed) {
      const key = `${entry.tenantId}:${entry.id}`;
      if (unique.has(key)) throw new Error(`Duplicate remote MCP integration: ${key}`);
      unique.add(key);
    }
    this.integrations = parsed;
  }

  list(actor: Principal): Array<Pick<RemoteMcpIntegration, "id" | "name" | "url" | "enabled" | "allowedTools">> {
    return this.integrations
      .filter((entry) => entry.tenantId === actor.tenantId)
      .map(({ id, name, url, enabled, allowedTools }) => ({ id, name, url, enabled, allowedTools }));
  }

  private requireIntegration(actor: Principal, id: string): RemoteMcpIntegration {
    const integration = this.integrations.find((entry) =>
      entry.id === id && entry.tenantId === actor.tenantId && entry.enabled
    );
    if (!integration) throw new Error("MCP_INTEGRATION_NOT_FOUND_OR_DISABLED");
    return integration;
  }

  private async withClient<T>(integration: RemoteMcpIntegration, fn: (client: Client) => Promise<T>): Promise<T> {
    const token = this.env[integration.tokenEnv] ?? "";
    if (!token) throw new Error("REMOTE_MCP_TOKEN_NOT_CONFIGURED");
    const client = new Client({ name: "toman-agent-platform", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(integration.url), {
      authProvider: { token: async () => token },
      redirectPolicy: "same-origin"
    });
    try {
      await client.connect(transport);
      return await fn(client);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  async listTools(actor: Principal, integrationId: string): Promise<McpToolSummary[]> {
    const integration = this.requireIntegration(actor, integrationId);
    return this.withClient(integration, async (client) => {
      const result = await client.listTools();
      return result.tools
        .filter((tool) => integration.allowedTools.includes(tool.name))
        .map((tool) => ({
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
          readOnly: tool.annotations?.readOnlyHint === true,
          destructive: tool.annotations?.destructiveHint === true
        }));
    });
  }

  async callReadOnlyTool(
    actor: Principal,
    integrationId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const integration = this.requireIntegration(actor, integrationId);
    if (!integration.allowedTools.includes(toolName)) throw new Error("REMOTE_MCP_TOOL_NOT_ALLOWLISTED");

    return this.withClient(integration, async (client) => {
      const listed = await client.listTools();
      const tool = listed.tools.find((candidate) => candidate.name === toolName);
      if (!tool) throw new Error("REMOTE_MCP_TOOL_NOT_FOUND");
      if (tool.annotations?.readOnlyHint !== true || tool.annotations?.destructiveHint === true) {
        throw new Error("REMOTE_MCP_TOOL_REQUIRES_APPROVAL_FLOW_NOT_IMPLEMENTED");
      }
      const result = await client.callTool({ name: toolName, arguments: args });
      const digest = createHash("sha256").update(JSON.stringify({ integrationId, toolName, args })).digest("hex");
      await this.store.appendAudit({
        id: randomUUID(),
        tenantId: actor.tenantId,
        actorId: actor.subject,
        agentId: "remote-mcp",
        eventType: "mcp.remote_tool.called",
        targetId: `${integrationId}:${toolName}`,
        inputDigest: digest,
        outcome: result.isError ? "failure" : "success",
        createdAt: new Date().toISOString()
      });
      return {
        isError: result.isError === true,
        content: result.content,
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {})
      };
    });
  }
}

export function createRemoteMcpService(env: NodeJS.ProcessEnv, store: AgentStore): RemoteMcpService {
  return new RemoteMcpService(env.AGENT_REMOTE_MCP_REGISTRY_JSON ?? "", env, store);
}
