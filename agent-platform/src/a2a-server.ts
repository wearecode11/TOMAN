import {
  A2A_PROTOCOL_VERSION, AGENT_CARD_PATH, Role, TaskState,
  type AgentCard, type Artifact, type Task, type TaskStatusUpdateEvent
} from "@a2a-js/sdk";
import {
  AgentEvent, DefaultRequestHandler,
  type AgentExecutor, type ExecutionEventBus, type RequestContext, type User
} from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, restHandler } from "@a2a-js/sdk/server/express";
import type { Express, Request } from "express";
import type { TokenAuthenticator } from "./auth.ts";
import type { AgentOrchestrator } from "./orchestrator.ts";
import type { Principal } from "./types.ts";
import type { AgentStore } from "./store.ts";
import { AgentStoreA2ATaskStore } from "./a2a-task-store.ts";

class AuthenticatedA2AUser implements User {
  readonly principal: Principal;
  constructor(principal: Principal) { this.principal = principal; }
  get isAuthenticated(): boolean { return true; }
  get userName(): string { return this.principal.subject; }
}

class TomanA2AExecutor implements AgentExecutor {
  private readonly cancelled = new Set<string>();
  constructor(private readonly orchestrator: AgentOrchestrator) {}

  async cancelTask(taskId: string, _eventBus: ExecutionEventBus): Promise<void> {
    this.cancelled.add(taskId);
  }

  async execute(context: RequestContext, eventBus: ExecutionEventBus): Promise<void> {
    const taskId = context.taskId;
    const contextId = context.contextId;
    const user = context.context.user;
    const principal = user instanceof AuthenticatedA2AUser ? user.principal : undefined;
    if (!principal) throw new Error("A2A_AUTHENTICATED_PRINCIPAL_REQUIRED");
    const text = context.userMessage.parts
      .map((part) => part.content?.$case === "text" ? part.content.value : "")
      .filter(Boolean)
      .join("\n")
      .trim();
    if (!text) throw new Error("A2A_TEXT_INPUT_REQUIRED");

    const initialTask: Task = context.task ?? {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: new Date().toISOString(), message: undefined },
      artifacts: [],
      history: [context.userMessage],
      metadata: context.userMessage.metadata
    };
    eventBus.publish(AgentEvent.task(initialTask));
    eventBus.publish(AgentEvent.statusUpdate({
      taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_WORKING, timestamp: new Date().toISOString(), message: undefined },
      metadata: {}
    } satisfies TaskStatusUpdateEvent));

    try {
      if (this.cancelled.has(taskId)) {
        eventBus.publish(AgentEvent.statusUpdate({
          taskId, contextId,
          status: { state: TaskState.TASK_STATE_CANCELED, timestamp: new Date().toISOString(), message: undefined },
          metadata: {}
        }));
        return;
      }
      const result = await this.orchestrator.chat(principal, { message: text, conversationId: contextId });
      const suffix = result.citations.length
        ? "\n\nمنابع بازیابی‌شده:\n" + result.citations.map((item) => `- ${item.title} — ${item.url} — ${item.status}`).join("\n")
        : "";
      const approvalSuffix = result.pendingApprovals.length
        ? `\n\nاقدام نیازمند تأیید: ${result.pendingApprovals.length} درخواست در انتظار تأیید قرار گرفت.`
        : "";
      const artifact: Artifact = {
        artifactId: crypto.randomUUID(),
        name: "TOMAN Agent response",
        description: "Generated response and citations",
        parts: [{
          content: { $case: "text", value: result.message + suffix + approvalSuffix },
          metadata: undefined,
          filename: "",
          mediaType: "text/plain"
        }],
        metadata: undefined,
        extensions: []
      };
      eventBus.publish(AgentEvent.artifactUpdate({
        taskId, contextId, artifact, lastChunk: true, append: false, metadata: undefined
      }));
      eventBus.publish(AgentEvent.statusUpdate({
        taskId, contextId,
        status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: new Date().toISOString(), message: undefined },
        metadata: undefined
      }));
    } finally {
      this.cancelled.delete(taskId);
    }
  }
}

export function mountA2A(
  app: Express,
  orchestrator: AgentOrchestrator,
  authenticator: TokenAuthenticator,
  publicBaseUrl: string,
  store: AgentStore
): void {
  const agentCard: AgentCard = {
    name: "TOMAN Agent",
    description: "TOMAN's authenticated multi-specialist commerce, legal research and workflow agent.",
    supportedInterfaces: [
      { url: `${publicBaseUrl}/a2a/rpc`, protocolBinding: "JSONRPC", tenant: "", protocolVersion: A2A_PROTOCOL_VERSION },
      { url: `${publicBaseUrl}/a2a`, protocolBinding: "HTTP+JSON", tenant: "", protocolVersion: A2A_PROTOCOL_VERSION }
    ],
    provider: { organization: "TOMAN", url: publicBaseUrl },
    version: "0.1.0",
    capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false },
    securitySchemes: {
      bearerAuth: {
        scheme: {
          $case: "httpAuthSecurityScheme",
          value: { description: "Audience-scoped TOMAN Agent access token", scheme: "Bearer", bearerFormat: "JWT" }
        }
      }
    },
    securityRequirements: [{ schemes: { bearerAuth: { list: [] } } }],
    defaultInputModes: ["text"],
    defaultOutputModes: ["text"],
    skills: [
      {
        id: "legal-research",
        name: "Legal research",
        description: "Search the tenant's versioned legal-source registry and prepare cited research.",
        tags: ["law", "legal", "research"],
        examples: ["Find the applicable rule for this contract date."],
        inputModes: ["text"], outputModes: ["text"], securityRequirements: [{ schemes: { bearerAuth: { list: [] } } }]
      },
      {
        id: "contract-drafting",
        name: "Contract drafting",
        description: "Prepare non-binding contract drafts and identify missing terms.",
        tags: ["contracts", "drafting"],
        examples: ["Prepare a draft logistics services agreement."],
        inputModes: ["text"], outputModes: ["text"], securityRequirements: [{ schemes: { bearerAuth: { list: [] } } }]
      },
      {
        id: "commerce-logistics",
        name: "Commerce and logistics",
        description: "Assist with commerce workflows, shipping and tracking integrations.",
        tags: ["commerce", "logistics"],
        examples: ["Prepare a shipment workflow."],
        inputModes: ["text"], outputModes: ["text"], securityRequirements: [{ schemes: { bearerAuth: { list: [] } } }]
      }
    ],
    documentationUrl: `${publicBaseUrl}/docs/TOMAN_AGENT_PLATFORM_ARCHITECTURE.md`,
    signatures: []
  };

  const taskStore = new AgentStoreA2ATaskStore(store);
  const executor = new TomanA2AExecutor(orchestrator);
  const requestHandler = new DefaultRequestHandler(agentCard, taskStore, executor);
  const userBuilder = async (request: Request): Promise<User> => {
    const principal = await authenticator.authenticateHeader(request.headers.authorization);
    if (!principal.scopes.includes("agent:chat")) throw new Error("INSUFFICIENT_SCOPE_AGENT_CHAT");
    return new AuthenticatedA2AUser(principal);
  };

  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: requestHandler }));
  app.use("/a2a/rpc", jsonRpcHandler({ requestHandler, userBuilder }));
  app.use("/a2a", restHandler({ requestHandler, userBuilder }));
}
