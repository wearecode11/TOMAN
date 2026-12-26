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
- `delegateToRemoteAgent({ integrationId, task, confirmExternalDataSharing: true, confirmMandate: true, mandate, mandateNonce, ownerSignature, skillId? })`.

Remote MCP calls are restricted by the server to allowlisted tools that explicitly declare `readOnlyHint=true` and do not declare `destructiveHint=true`. MCP output is untrusted external content.

Every outbound A2A delegation requires the dedicated a2a:delegate scope, explicit external-data-sharing consent, explicit mandate confirmation, an enrolled owner P-256 ECDSA public key, a fresh mandate nonce and a valid owner signature. The signed canonical payload binds tenant, owner, remote integration, exact task digest, normalized mandate digest and nonce. The public key and signature are sent in A2A message metadata and task text so a protocol-aware counterpart can verify the owner proof independently. Replaying a nonce is rejected.

The SDK exposes getA2AOwnerSigningKeyStatus(), createA2AOwnerSigningKeyChallenge() and registerA2AOwnerSigningKey() for public-key enrollment. Browser-side helpers generateA2AOwnerSigningKeyPair(), createA2AMandateSigningMessageAsync() and signA2AOwnerMessage() create and sign mandates using WebCrypto. For revocation, use createA2AMandateRevocationMessage() and signA2AOwnerMessage(), then call revokeRemoteA2AMandate(id, input). Owner revocation is bound to the exact delegation ID and mandate digest, and its record, audit row and deletion of the task-scoped callback route are committed atomically in PostgreSQL. Callback receipts and task polling/cancellation projections use the same delegation-row lock, so callbacks or stale status writes racing with revocation cannot write new output or restore callback credentials after the revocation commits.

The Agent UI stores the non-extractable private CryptoKey in that browser's IndexedDB; the private key is not sent to the server. TOMAN stores only the public JWK in encrypted AgentStore storage. This initial version permits one owner key and does not provide key rotation, backup, recovery or cross-device synchronization. Losing the browser's private key prevents further signing and revocation through that key; do not bypass the signature check.

Owner signature verification does not mean the remote agent has accepted or will obey the mandate. A verified counterpart identity registry and cryptographic counterpart acceptance are not included yet. The allowed data classes are owner declarations rather than automatic PII/confidentiality scanning. Remote outputs and callbacks remain untrusted. Revoking the local mandate is distinct from sending remote CancelTask.



The Agent UI includes an **ایجنت‌های همکار** panel backed by these APIs. It shows the latest saved remote task output as untrusted external content, supports manual status refresh and offers a browser-confirmed cancellation button only for non-terminal task states. The server still enforces the `a2a:cancel` scope; hiding or showing a UI button is not an authorization boundary.
