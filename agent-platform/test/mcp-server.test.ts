import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { MemoryAgentStore } from "../src/store.ts";
import { LegalKnowledgeService } from "../src/legal.ts";
import { ToolRegistry } from "../src/tools.ts";
import { readAuthConfig, TokenAuthenticator } from "../src/auth.ts";
import { mountMcp } from "../src/mcp-server.ts";
import type { RemoteA2AService, RemoteA2ADelegationRecord } from "../src/a2a-client.ts";
import type { Principal } from "../src/types.ts";
import { resolveStableMcpProfile, validateMcpOAuthConfiguration } from "../src/mcp-server.ts";

const actor: Principal = {
  subject: "user-connector-7", tenantId: "tenant-connector",
  scopes: ["agent:chat", "legal:read"], roles: ["user"]
};

test("MCP profile IDs persist across reconnects and differ for separate tenant accounts", async () => {
  const store = new MemoryAgentStore();
  const first = await resolveStableMcpProfile(store, actor);
  const second = await resolveStableMcpProfile(store, actor);
  const otherTenant = await resolveStableMcpProfile(store, { ...actor, tenantId: "tenant-work" });
  const otherUser = await resolveStableMcpProfile(store, { ...actor, subject: "user-connector-8" });

  assert.equal(first.id, second.id);
  assert.match(first.id, /^toman_profile_[0-9a-f]{32}$/);
  assert.notEqual(first.id, otherTenant.id);
  assert.notEqual(first.id, otherUser.id);
  assert.equal((await store.list(actor.tenantId, actor.subject, "mcp-profile")).length, 1);
});

test("MCP OAuth metadata requires exact resource audience and PKCE S256", () => {
  const resourceUrl = "https://agent.example.com/mcp";
  const metadata = {
    issuer: "https://auth.example.com",
    authorization_endpoint: "https://auth.example.com/authorize",
    token_endpoint: "https://auth.example.com/token",
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    client_id_metadata_document_supported: true
  };
  const valid = validateMcpOAuthConfiguration({
    resourceUrl,
    oauthMetadataJson: JSON.stringify(metadata),
    expectedIssuer: metadata.issuer,
    expectedAudience: resourceUrl,
    nodeEnv: "production"
  });
  assert.equal(valid.resourceUrl.href, resourceUrl);
  assert.equal(valid.oauthMetadata.issuer, metadata.issuer);

  assert.throws(() => validateMcpOAuthConfiguration({
    resourceUrl,
    oauthMetadataJson: JSON.stringify({ ...metadata, code_challenge_methods_supported: ["plain"] }),
    expectedIssuer: metadata.issuer,
    expectedAudience: resourceUrl,
    nodeEnv: "production"
  }), /MCP_OAUTH_REQUIRES_PKCE_S256/);

  assert.throws(() => validateMcpOAuthConfiguration({
    resourceUrl,
    oauthMetadataJson: JSON.stringify(metadata),
    expectedIssuer: metadata.issuer,
    expectedAudience: "https://agent.example.com",
    nodeEnv: "production"
  }), /MCP_OAUTH_AUDIENCE_MUST_MATCH_RESOURCE_URL/);
});

test("MCP HTTP endpoint publishes OAuth resource metadata, ChatGPT tool scopes and a safe purchase intent", async () => {
  const store = new MemoryAgentStore();
  const app = express();
  const httpServer = createServer(app);
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address() as AddressInfo;
  const resourceUrl = `http://127.0.0.1:${address.port}/mcp`;
  const issuer = "https://identity.example.com/";
  const scopes = ["agent:chat", "legal:read", "contracts:draft", "commerce:request", "approval:read", "approval:decide", "a2a:read", "a2a:delegate", "a2a:cancel"];
  const authenticator = new TokenAuthenticator(readAuthConfig({
    NODE_ENV: "development",
    AGENT_DEV_BEARER_TOKEN: "mcp-integration-test-token",
    AGENT_DEV_TENANT_ID: "tenant-mcp-test",
    AGENT_DEV_SUBJECT: "user-mcp-test",
    AGENT_DEV_SCOPES: scopes.join(" ")
  } as NodeJS.ProcessEnv));
  const tools = new ToolRegistry(store, new LegalKnowledgeService(store));
  const orchestrator = { chat: async () => ({
    conversationId: "conversation-mcp-test",
    message: "TOMAN test response",
    specialistAgents: [],
    specialistReports: [],
    pendingApprovals: [],
    requiresHumanReview: false,
    citations: [],
    artifacts: [],
    attachments: []
  }) };
  const a2aRecord = {
    id: "delegation-mcp-test",
    tenantId: "tenant-mcp-test",
    ownerId: "user-mcp-test",
    integrationId: "partner-reviewer",
    remoteAgentName: "Partner Reviewer",
    remoteTaskId: "remote-task-mcp-test",
    remoteContextId: "remote-context-mcp-test",
    resourceType: "task" as const,
    state: "TASK_STATE_WORKING",
    stateCategory: "working" as const,
    taskDigest: "a".repeat(64),
    mandateStatus: "owner_signed" as const,
    counterpartyAcceptanceRequired: true,
    counterpartyAcceptanceStatus: "accepted" as const,
    outputText: ["Untrusted remote review result"],
    trust: "untrusted_external_agent_content" as const,
    sharingConsent: "explicitly_confirmed" as const,
    pushNotifications: "configured" as const,
    callbackCredentialVersion: 1,
    callbackCredentialStatus: "active" as const,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastSyncedAt: new Date().toISOString()
  } satisfies RemoteA2ADelegationRecord;
  let cancelCalls = 0;
  const remoteA2A = {
    list: () => [{
      id: "partner-reviewer",
      name: "Partner Reviewer",
      baseUrl: "https://agent.example.com",
      enabled: true,
      allowedSkills: ["contract-review"],
      mandateAcceptanceConfigured: true,
      mandateAcceptanceRequired: true,
      agentCardVerificationConfigured: true,
      agentCardSignatureRequired: true
    }],
    getOwnerSigningKey: async () => ({
      configured: true,
      tenantId: "tenant-mcp-test",
      ownerId: "user-mcp-test",
      keyId: "b".repeat(64),
      algorithm: "ECDSA-P256-SHA256" as const,
      createdAt: new Date().toISOString()
    }),
    createOwnerSigningKeyChallenge: async () => ({
      challengeId: "11111111-1111-4111-8111-111111111111",
      message: "TOMAN-A2A-OWNER-KEY-CHALLENGE-V1\nchallenge-test",
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString()
    }),
    createOwnerSigningHandoff: async (_actor: Principal, input: {
      integrationId: string; task: string; mandate: Record<string, unknown>;
    }) => {
      assert.equal(input.integrationId, "partner-reviewer");
      assert.equal(input.task, "Review this agreement.");
      assert.equal(input.mandate.purpose, "Prepare a risk report");
      return {
        handoffToken: "h".repeat(43),
        handoffId: "c".repeat(64),
        expiresAt: new Date(Date.now() + 3 * 60_000).toISOString()
      };
    },
    listTasks: async () => ({ tasks: [a2aRecord] }),
    getOwnerSigningHandoffStatus: async () => ({
      status: "submitted" as const,
      expiresAt: new Date(Date.now() + 3 * 60_000).toISOString(),
      delegationId: "delegation-mcp-test"
    }),
    getTask: async () => a2aRecord,
    refreshTask: async () => a2aRecord,
    cancelTask: async (_actor: Principal, _id: string, confirmed: boolean) => {
      assert.equal(confirmed, true);
      cancelCalls += 1;
      return { ...a2aRecord, state: "TASK_STATE_CANCELED", stateCategory: "canceled" as const };
    }
  } as unknown as RemoteA2AService;
  const execution = { configuredExecutors: () => [] };
  const oauthMetadata = {
    issuer,
    authorization_endpoint: "https://identity.example.com/authorize",
    token_endpoint: "https://identity.example.com/token",
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    client_id_metadata_document_supported: true
  };
  try {
    mountMcp(app, authenticator, tools, {
      resourceUrl,
      oauthMetadataJson: JSON.stringify(oauthMetadata),
      expectedIssuer: issuer,
      expectedAudience: resourceUrl,
      nodeEnv: "development"
    }, store, orchestrator as never, remoteA2A, execution as never, false);

    const metadataResponse = await fetch(
      `http://127.0.0.1:${address.port}/.well-known/oauth-protected-resource/mcp`
    );
    assert.equal(metadataResponse.status, 200);
    const metadata = await metadataResponse.json() as {
      resource: string; authorization_servers: string[]; scopes_supported: string[];
    };
    assert.equal(metadata.resource, resourceUrl);
    assert.deepEqual(metadata.authorization_servers, [issuer]);
    assert.ok(metadata.scopes_supported.includes("commerce:request"));
    assert.ok(metadata.scopes_supported.includes("approval:decide"));

    const unauthorized = await fetch(resourceUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "toman-mcp-test", version: "1.0.0" }
        }
      })
    });
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get("www-authenticate") ?? "", /resource_metadata=/);

    const send = async (payload: Record<string, unknown>, initialized = false) => {
      const response = await fetch(resourceUrl, {
        method: "POST",
        headers: {
          authorization: "Bearer mcp-integration-test-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(initialized ? { "mcp-protocol-version": "2025-03-26" } : {})
        },
        body: JSON.stringify(payload)
      });
      const body = await response.text();
      let json: Record<string, unknown>;
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        const line = body.split("\n").find((value) => value.startsWith("data: "));
        assert.ok(line, "MCP SSE response must contain a data event");
        json = JSON.parse(line.slice(6)) as Record<string, unknown>;
      } else {
        json = body ? JSON.parse(body) as Record<string, unknown> : {};
      }
      return { response, json };
    };

    const initialized = await send({
      jsonrpc: "2.0", id: 2, method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "toman-mcp-test", version: "1.0.0" }
      }
    });
    assert.equal(initialized.response.status, 200);
    const toolsList = await send({
      jsonrpc: "2.0", id: 3, method: "tools/list", params: {}
    }, true);
    assert.equal(toolsList.response.status, 200);
    const toolListResult = toolsList.json.result as { tools: Array<Record<string, unknown>> };
    const getProfile = toolListResult.tools.find((tool) => tool.name === "get_profile");
    const purchaseTool = toolListResult.tools.find((tool) => tool.name === "commerce_purchase_request");
    const contractTool = toolListResult.tools.find((tool) => tool.name === "contract_draft_prepare");
    const approvalStatusTool = toolListResult.tools.find((tool) => tool.name === "toman_approval_status");
    const approvalDecisionTool = toolListResult.tools.find((tool) => tool.name === "toman_approval_decide");
    assert.ok(getProfile);
    assert.ok(purchaseTool);
    assert.ok(contractTool);
    assert.ok(approvalStatusTool);
    assert.ok(approvalDecisionTool);
    assert.equal((contractTool._meta as Record<string, unknown>).securitySchemes &&
      (((contractTool._meta as Record<string, unknown>).securitySchemes as Array<{scopes:string[]}>)[0]?.scopes[0]), "contracts:draft");
    assert.equal((((approvalDecisionTool._meta as Record<string, unknown>).securitySchemes as Array<{scopes:string[]}>)[0]?.scopes[0]), "approval:decide");
    assert.equal((getProfile._meta as Record<string, unknown>)["openai/profile"], true);
    assert.deepEqual(
      ((purchaseTool._meta as Record<string, unknown>).securitySchemes as Array<Record<string, unknown>>)[0],
      { type: "oauth2", scopes: ["commerce:request"] }
    );

    const purchase = await send({
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: {
        name: "commerce_purchase_request",
        arguments: {
          merchantRef: "merchant-mcp-test",
          productRef: "SKU-MCP-1",
          quantity: 2,
          asset: "TOMAN",
          maxTotal: "125"
        }
      }
    }, true);
    assert.equal(purchase.response.status, 200);
    const callResult = purchase.json.result as {
      isError?: boolean;
      structuredContent?: {
        result: { status: string; execution: string };
        approval: { id: string; status: string; pendingApprovalDigest: string };
      };
    };
    assert.notEqual(callResult.isError, true);
    assert.equal(callResult.structuredContent?.result.status, "approval_required");
    assert.equal(callResult.structuredContent?.result.execution, "not_started");
    assert.equal(callResult.structuredContent?.approval.status, "pending");
    const approvalId = String(callResult.structuredContent?.approval.id ?? "");
    const pendingDigest = String(callResult.structuredContent?.approval.pendingApprovalDigest ?? "");
    assert.match(approvalId, /^[0-9a-f-]{36}$/i);
    assert.match(pendingDigest, /^[0-9a-f]{64}$/);

    const approvalStatus = await send({
      jsonrpc: "2.0", id: 5, method: "tools/call",
      params: { name: "toman_approval_status", arguments: { approvalId } }
    }, true);
    const statusResult = approvalStatus.json.result as {
      structuredContent?: { found: boolean; approval: { status: string; pendingApprovalDigest: string } };
    };
    assert.equal(statusResult.structuredContent?.found, true);
    assert.equal(statusResult.structuredContent?.approval.status, "pending");
    assert.equal(statusResult.structuredContent?.approval.pendingApprovalDigest, pendingDigest);

    const decision = await send({
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: {
        name: "toman_approval_decide",
        arguments: {
          approvalId,
          pendingApprovalDigest: pendingDigest,
          decision: "approved",
          confirmationPhrase: "I CONFIRM THIS EXACT TOMAN REQUEST"
        }
      }
    }, true);
    const decisionResult = decision.json.result as {
      structuredContent?: { approvalId: string; status: string; execution: string };
    };
    assert.equal(decisionResult.structuredContent?.status, "approved");
    assert.equal(decisionResult.structuredContent?.execution, "not_executed");
    const approvedRecord = await store.get<{status:string}>(
      "tenant-mcp-test", "user-mcp-test", "approval", approvalId
    );
    assert.equal(approvedRecord?.status, "approved");

    const contractDraft = await send({
      jsonrpc: "2.0", id: 7, method: "tools/call",
      params: {
        name: "contract_draft_prepare",
        arguments: {
          title: "Test services agreement",
          contractType: "services",
          jurisdiction: "IR",
          parties: [
            { legalName: "Buyer Company", role: "buyer" },
            { legalName: "Supplier Company", role: "supplier" }
          ],
          keyTerms: { scope: "Prepare a non-binding test draft", payment: "Subject to later review" }
        }
      }
    }, true);
    const draftResult = contractDraft.json.result as {
      structuredContent?: { result: { status: string; content: string; title: string }; risk: string };
    };
    assert.equal(draftResult.structuredContent?.risk, "draft_only");
    assert.equal(draftResult.structuredContent?.result.status, "draft_only");
    assert.match(draftResult.structuredContent?.result.content ?? "", /Test services agreement/);

    const a2aAgentListTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_agents_list");
    const a2aOwnerKeyTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_owner_key_status");
    const a2aOwnerKeyChallengeTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_owner_key_challenge");
    const a2aHandoffTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_handoff_create");
    const a2aHandoffStatusTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_handoff_status");
    const a2aTasksListTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_tasks_list");
    const a2aTaskStatusTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_task_status");
    const a2aTaskRefreshTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_task_refresh");
    const a2aTaskCancelTool = toolListResult.tools.find((tool) => tool.name === "toman_a2a_task_cancel");
    assert.ok(a2aAgentListTool);
    assert.ok(a2aOwnerKeyTool);
    assert.ok(a2aOwnerKeyChallengeTool);
    assert.ok(a2aHandoffTool);
    assert.ok(a2aHandoffStatusTool);
    assert.equal((((a2aOwnerKeyChallengeTool._meta as Record<string, unknown>).securitySchemes as Array<{scopes:string[]}>)[0]?.scopes[0]), "a2a:delegate");
    assert.ok(a2aTasksListTool);
    assert.ok(a2aTaskStatusTool);
    assert.ok(a2aTaskRefreshTool);
    assert.ok(a2aTaskCancelTool);
    assert.equal((((a2aTaskCancelTool._meta as Record<string, unknown>).securitySchemes as Array<{scopes:string[]}>)[0]?.scopes[0]), "a2a:cancel");

    const agents = await send({
      jsonrpc: "2.0", id: 9, method: "tools/call",
      params: { name: "toman_a2a_agents_list", arguments: {} }
    }, true);
    const agentsResult = agents.json.result as {
      structuredContent?: { agents: Array<{id:string;mandateAcceptanceConfigured:boolean}> };
    };
    assert.equal(agentsResult.structuredContent?.agents[0]?.id, "partner-reviewer");
    assert.equal(agentsResult.structuredContent?.agents[0]?.mandateAcceptanceConfigured, true);

    const tasks = await send({
      jsonrpc: "2.0", id: 10, method: "tools/call",
      params: { name: "toman_a2a_tasks_list", arguments: { limit: 10 } }
    }, true);
    const tasksResult = tasks.json.result as {
      structuredContent?: { tasks: Array<Record<string, unknown>>; trust: string };
    };
    assert.equal(tasksResult.structuredContent?.trust, "untrusted_external_agent_content");
    assert.equal(tasksResult.structuredContent?.tasks[0]?.id, "delegation-mcp-test");
    assert.equal(tasksResult.structuredContent?.tasks[0]?.callbackId, undefined);

    const ownerKey = await send({
      jsonrpc: "2.0", id: 12, method: "tools/call",
      params: { name: "toman_a2a_owner_key_status", arguments: {} }
    }, true);
    const ownerKeyResult = ownerKey.json.result as {
      structuredContent?: { configured: boolean; keyId: string };
    };
    assert.equal(ownerKeyResult.structuredContent?.configured, true);
    assert.equal(ownerKeyResult.structuredContent?.keyId, "b".repeat(64));
    assert.equal("tenantId" in (ownerKeyResult.structuredContent ?? {}), false);

    const previousOwnerPortalUrl = process.env.AGENT_OWNER_PORTAL_URL;
    process.env.AGENT_OWNER_PORTAL_URL = "https://toman.example.test";
    const ownerKeyChallenge = await send({
      jsonrpc: "2.0", id: 14, method: "tools/call",
      params: { name: "toman_a2a_owner_key_challenge", arguments: {} }
    }, true);
    const challengeResult = ownerKeyChallenge.json.result as {
      structuredContent?: {
        challengeId: string; message: string; expiresAt: string; ownerPortalUrl?: string;
        securityBoundary: string; nextStep: string;
      };
    };
    assert.equal(challengeResult.structuredContent?.challengeId, "11111111-1111-4111-8111-111111111111");
    assert.equal(challengeResult.structuredContent?.ownerPortalUrl, "https://toman.example.test/#a2a");
    if (previousOwnerPortalUrl === undefined) delete process.env.AGENT_OWNER_PORTAL_URL;
    else process.env.AGENT_OWNER_PORTAL_URL = previousOwnerPortalUrl;
    assert.match(challengeResult.structuredContent?.message ?? "", /TOMAN-A2A-OWNER-KEY-CHALLENGE-V1/);
    assert.equal(challengeResult.structuredContent?.securityBoundary, "challenge_only_no_key_generation_no_signature_no_delegation");
    assert.match(challengeResult.structuredContent?.nextStep ?? "", /Never send the private key to ChatGPT/);

    process.env.AGENT_OWNER_PORTAL_URL = "https://toman.example.test";
    const handoff = await send({
      jsonrpc: "2.0", id: 15, method: "tools/call",
      params: {
        name: "toman_a2a_handoff_create",
        arguments: {
          integrationId: "partner-reviewer",
          task: "Review this agreement.",
          mandate: {
            purpose: "Prepare a risk report",
            dataClasses: ["business_confidential"],
            allowedOutputs: ["analysis", "draft"],
            expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            maxOutputCharacters: 6000
          }
        }
      }
    }, true);
    const handoffResult = handoff.json.result as {
      structuredContent?: { ownerPortalUrl: string; handoffId: string; expiresAt: string; securityBoundary: string };
    };
    assert.equal(handoffResult.structuredContent?.ownerPortalUrl,
      "https://toman.example.test/#a2a?handoff=" + "h".repeat(43));
    assert.equal(handoffResult.structuredContent?.securityBoundary,
      "one_time_owner_bound_handoff_no_signature_no_remote_dispatch");
    assert.equal(handoffResult.structuredContent?.handoffId, "c".repeat(64));
    const handoffStatus = await send({
      jsonrpc: "2.0", id: 16, method: "tools/call",
      params: { name: "toman_a2a_handoff_status", arguments: { handoffId: "c".repeat(64) } }
    }, true);
    const handoffStatusResult = handoffStatus.json.result as {
      structuredContent?: { status: string; delegationId: string; task: { id: string }; trust: string };
    };
    assert.equal(handoffStatusResult.structuredContent?.status, "submitted");
    assert.equal(handoffStatusResult.structuredContent?.delegationId, "delegation-mcp-test");
    assert.equal(handoffStatusResult.structuredContent?.task.id, "delegation-mcp-test");
    assert.equal(handoffStatusResult.structuredContent?.trust, "untrusted_external_agent_content");
    if (previousOwnerPortalUrl === undefined) delete process.env.AGENT_OWNER_PORTAL_URL;
    else process.env.AGENT_OWNER_PORTAL_URL = previousOwnerPortalUrl;

    const taskStatus = await send({
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: { name: "toman_a2a_task_status", arguments: { delegationId: "delegation-mcp-test" } }
    }, true);
    const taskStatusResult = taskStatus.json.result as {
      structuredContent?: { task: { stateCategory: string; trust: string }; trust: string };
    };
    assert.equal(taskStatusResult.structuredContent?.task.stateCategory, "working");
    assert.equal(taskStatusResult.structuredContent?.task.trust, "untrusted_external_agent_content");

    const taskRefresh = await send({
      jsonrpc: "2.0", id: 14, method: "tools/call",
      params: { name: "toman_a2a_task_refresh", arguments: { delegationId: "delegation-mcp-test" } }
    }, true);
    const taskRefreshResult = taskRefresh.json.result as {
      structuredContent?: { task: { id: string; trust: string }; trust: string };
    };
    assert.equal(taskRefreshResult.structuredContent?.task.id, "delegation-mcp-test");
    assert.equal(taskRefreshResult.structuredContent?.trust, "untrusted_external_agent_content");

    const canceled = await send({
      jsonrpc: "2.0", id: 11, method: "tools/call",
      params: {
        name: "toman_a2a_task_cancel",
        arguments: {
          delegationId: "delegation-mcp-test",
          confirmRemoteCancellation: true,
          confirmationPhrase: "I CONFIRM CANCELLATION OF THIS TOMAN TASK"
        }
      }
    }, true);
    const canceledResult = canceled.json.result as {
      structuredContent?: { task: { stateCategory: string }; remoteOperation: string };
    };
    assert.equal(canceledResult.structuredContent?.task.stateCategory, "canceled");
    assert.equal(canceledResult.structuredContent?.remoteOperation, "cancel_requested_and_remote_task_response_verified");
    assert.equal(cancelCalls, 1);

    const chat = await send({
      jsonrpc: "2.0", id: 8, method: "tools/call",
      params: { name: "toman_agent_chat", arguments: { message: "Give me a short TOMAN status update." } }
    }, true);
    const chatResult = chat.json.result as {
      structuredContent?: { message: string; requiresHumanReview: boolean };
    };
    assert.equal(chatResult.structuredContent?.message, "TOMAN test response");
    assert.equal(chatResult.structuredContent?.requiresHumanReview, false);

    const dispatchUnavailable = !toolListResult.tools.some((tool) => tool.name === "toman_approval_dispatch");
    assert.equal(dispatchUnavailable, true, "dispatch is not exposed without an enabled worker and registered executors");
    const afterDecision = await store.get<{status:string}>(
      "tenant-mcp-test", "user-mcp-test", "approval", approvalId
    );
    assert.equal(afterDecision?.status, "approved");
    assert.notEqual(afterDecision?.status, "executed");
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => error ? reject(error) : resolve());
    });
  }
});
