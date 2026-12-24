# @toman/agent-sdk

Typed TypeScript client for the TOMAN Agent Platform REST API.

## Authentication

The host application must supply a fresh, audience-scoped access token through `getAccessToken`. The SDK does not persist API keys, OAuth tokens, wallet keys or browser secrets.

## Example

```ts
import { TomanAgentClient } from "@toman/agent-sdk";

const client = new TomanAgentClient({
  baseUrl: "https://agent-api.example.com",
  getAccessToken: async () => authSession.getAccessToken()
});

const result = await client.chat({ message: "پیش‌نویس قرارداد حمل تهیه کن" });
console.log(result.message, result.citations);

// Stream text deltas, then receive the final structured response.
for await (const event of client.chatStream({ message: "شرایط قرارداد را بررسی کن" })) {
  if (event.type === "delta") renderAssistantText(event.text);
  if (event.type === "complete") renderChatMetadata(event.response);
}
```

The SDK `chatStream()` method consumes `/v1/agent/chat/stream` and yields typed `delta` and `complete` events. Pass an optional `AbortSignal` as the second argument to cancel a request. The final `complete` event contains the same structured result shape as `chat()`.

Approving an action changes the approval record only. It does not itself execute a bank, government, carrier or blockchain action. The SDK exposes a separate `dispatchApproval(id)` call and `getExecutionJob(id)` status read; dispatch requires the `actions:execute` scope and a live server Worker plus a code-registered adapter. `getExecutionCapabilities()` reports whether the Worker is enabled and which server adapter names are registered. No real external adapter is registered by this repository yet.

The `chat()` response includes artifact metadata for generated drafts. Retrieve the private artifact body with `getArtifact(id)`; the API enforces the `artifacts:read` scope and tenant/user ownership. Draft artifacts are not official filings or signed contracts.

## Workflow plans

The SDK can create and track tenant-owned workflow plans. These APIs save ordered steps and dependencies; they do not execute external actions.

```ts
const { workflow } = await client.createWorkflow({
  title: "قرارداد حمل محموله",
  goal: "تهیه قرارداد و پیگیری تحویل بار",
  steps: [
    { id: "review", title: "بررسی مدارک", description: "مدارک طرفین و محموله بررسی شود.", actionClass: "read_only" },
    { id: "draft", title: "تهیه قرارداد", description: "پیش‌نویس قرارداد حمل تهیه شود.", actionClass: "draft_only", dependsOn: ["review"] },
    { id: "booking", title: "رزرو حمل", description: "رزرو پس از تأیید صریح صاحب حساب انجام شود.", actionClass: "requires_human_approval", dependsOn: ["draft"] }
  ]
});
await client.activateWorkflow(workflow.id);
await client.updateWorkflowStep(workflow.id, "review", {
  status: "in_progress"
});
```

Available methods: `createWorkflow`, `listWorkflows`, `getWorkflow`, `activateWorkflow`, `pauseWorkflow`, `resumeWorkflow`, `cancelWorkflow` and `updateWorkflowStep`. A step marked `completed_reported` records an owner-reported statement, not independent evidence. The workflow plan state is separate from the durable approved-action queue. The queue uses PostgreSQL encrypted payload/result storage, idempotency keys, lease-based claims, bounded retries and dead-letter states. Queue delivery is at least once, so every external adapter must honor the supplied idempotency key. The stock service registers no external executor; enabling a worker without a code-registered adapter fails startup.

## Approved-action execution

```ts
const capabilities = await client.getExecutionCapabilities();
if (capabilities.workerEnabled && capabilities.registeredExecutors.includes("carrier_booking")) {
  const queued = await client.dispatchApproval(approvalId);
  const current = await client.getExecutionJob(queued.job.id);
  console.log(current.job.status);
}
```

This explicit dispatch is a separate step after approval. The server verifies the immutable approval digest again before the adapter runs. The queue is at-least-once; an external adapter must be idempotent and use the provided idempotency key. The SDK does not implement or configure an external executor.

## Document attachments

Use `uploadAttachment({ conversationId, fileName, mimeType, bytes })` to upload a supported PDF, TXT, Markdown, CSV or JSON file. Pass the returned attachment ID in `chat({ message, conversationId, attachmentIds })`. The API binds each attachment to the authenticated user and conversation and extracts a bounded text representation. Scanned PDFs may have no extractable text; DOCX, image OCR and spreadsheet formats are not included in this initial release.

## MCP and A2A integrations

The SDK exposes:
- `listRemoteMcpIntegrations()` and `listRemoteMcpTools(integrationId)`;
- `callRemoteMcpReadOnlyTool({ integrationId, toolName, arguments })`;
- `listRemoteA2AAgents()`;
- `delegateToRemoteAgent({ integrationId, task, confirmExternalDataSharing: true, confirmMandate: true, mandate, skillId? })`.

Remote MCP calls are restricted by the server to allowlisted tools that explicitly declare `readOnlyHint=true` and do not declare `destructiveHint=true`. MCP output is untrusted external content.

Every outbound A2A delegation requires the dedicated `a2a:delegate` scope, `confirmExternalDataSharing: true`, and `confirmMandate: true`. The owner-confirmed mandate contains purpose, permitted data classes, permitted output classes, expiry (1 minute to 7 days) and an output character cap. Its digest is stored with the delegation and transmitted in A2A message metadata and task text. The fixed non-delegable list excludes payments, asset transfers, contract signatures, government filings, blockchain transactions and binding legal decisions. This is a TOMAN-side local policy envelope, not a cryptographic signature by the owner's private key or a bilateral guarantee that the remote agent will obey it. Data-class selection is an owner declaration, not an automatic PII/confidentiality scan. Remote outputs remain untrusted and cannot authorize TOMAN side effects. Remote agent endpoints and credentials are configured by the tenant administrator, not by ordinary browser clients.

Successful task delegations are saved under the caller's tenant/user and can be listed with `listRemoteA2ATasks()`, fetched with `getRemoteA2ATask(id)` and refreshed from the remote agent through `refreshRemoteA2ATask(id)`. Remote cancellation is separate: `cancelRemoteA2ATask(id, true)` requires the `a2a:cancel` scope and explicit confirmation; only submitted, working or input-required remote tasks can be cancelled.

When the remote Agent Card declares `capabilities.pushNotifications=true` and the server has a public HTTPS URL, TOMAN registers an A2A push notification configuration with a task-specific Bearer credential. The raw credential is sent only to the remote push-configuration operation; the encrypted local callback route stores its SHA-256 hash. Incoming callbacks are bound to one tenant, owner, integration and remote task ID. Identical event bodies are deduplicated; older status timestamps cannot roll state backwards. Callback receipt, state projection and audit event commit atomically in PostgreSQL. If the remote agent does not advertise push support, use explicit `refreshRemoteA2ATask()` polling.

The callback Bearer credential is not a provider-signed event or mTLS identity proof. A stolen token can spoof events for its single task until mandate expiry; production still requires TLS ingress controls, secret rotation and independent security review. Callback output is always untrusted and cannot dispatch external actions.


The Agent UI includes an **ایجنت‌های همکار** panel backed by these APIs. It shows the latest saved remote task output as untrusted external content, supports manual status refresh and offers a browser-confirmed cancellation button only for non-terminal task states. The server still enforces the `a2a:cancel` scope; hiding or showing a UI button is not an authorization boundary.
