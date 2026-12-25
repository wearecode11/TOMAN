import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID, webcrypto } from "node:crypto";
import { TaskState, generateAgentCardSignature, type SendMessageRequest, type TaskPushNotificationConfig } from "@a2a-js/sdk";
import { createRemoteA2AAuthenticatedFetch, RemoteA2AService } from "../src/a2a-client.ts";
import { isPublicRemoteAddress, resolvePinnedPublicAddress } from "../src/a2a-safe-transport.ts";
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

const TEST_NON_DELEGABLE_ACTIONS = [
  "payments", "asset_transfers", "contract_signatures",
  "government_filings", "blockchain_transactions", "binding_legal_decisions"
] as const;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map((key) =>
      JSON.stringify(key) + ":" + stableJson(record[key])
    ).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

async function signMandateForTest(
  service: RemoteA2AService,
  principal: Principal,
  input: {
    integrationId: string;
    task: string;
    skillId?: string;
    mandate: ReturnType<typeof testMandate>;
  }
): Promise<{
  mandateNonce: string;
  ownerSignature: { keyId: string; signature: string };
  privateKey: CryptoKey;
  keyId: string;
  challengeId: string;
  publicKeyJwk: { kty: "EC"; crv: "P-256"; x: string; y: string };
  proofSignature: string;
}> {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const publicKeyJwk = {
    kty: "EC" as const, crv: "P-256" as const, x: exported.x!, y: exported.y!
  };
  const challenge = await service.createOwnerSigningKeyChallenge(principal);
  const proofSignature = Buffer.from(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    pair.privateKey,
    new TextEncoder().encode(challenge.message)
  )).toString("base64url");
  const registered = await service.registerOwnerSigningKey(principal, {
    challengeId: challenge.challengeId,
    publicKeyJwk,
    proofSignature
  });
  const mandateNonce = randomUUID();
  const normalizedMandate = {
    ...input.mandate,
    purpose: input.mandate.purpose.trim(),
    expiresAt: new Date(Date.parse(input.mandate.expiresAt)).toISOString(),
    nonDelegableActions: TEST_NON_DELEGABLE_ACTIONS
  };
  const taskDigest = createHash("sha256").update(JSON.stringify({
    integrationId: input.integrationId,
    skillId: input.skillId ?? null,
    task: input.task
  })).digest("hex");
  const mandateDigest = createHash("sha256").update(stableJson(normalizedMandate)).digest("hex");
  const message = stableJson({
    domain: "TOMAN-A2A-MANDATE-V1",
    tenantId: principal.tenantId,
    ownerId: principal.subject,
    integrationId: input.integrationId,
    remoteAgentBaseUrl: entry.baseUrl,
    confirmExternalDataSharing: true,
    confirmMandate: true,
    taskDigest,
    mandateDigest,
    mandateNonce,
    mandate: normalizedMandate
  });
  const signature = Buffer.from(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    pair.privateKey,
    new TextEncoder().encode(message)
  )).toString("base64url");
  return {
    mandateNonce,
    ownerSignature: { keyId: registered.keyId, signature },
    privateKey: pair.privateKey,
    keyId: registered.keyId,
    challengeId: challenge.challengeId,
    publicKeyJwk,
    proofSignature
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

async function signCounterpartyDecision(
  privateKey: CryptoKey,
  publicKeyJwk: { kty: "EC"; crv: "P-256"; x: string; y: string },
  request: SendMessageRequest,
  decision: "accept" | "reject",
  remoteTaskId = "remote-task-1"
): Promise<{
  algorithm: "ECDSA-P256-SHA256";
  keyId: string;
  signature: string;
  decision: "accept" | "reject";
  decidedAt: string;
}> {
  const requestMessage = request.message as unknown as { metadata: Record<string, unknown> };
  const metadata = requestMessage.metadata;
  const challenge = metadata.tomanMandateAcceptanceChallenge as {
    remoteAgentId: string; remoteAgentBaseUrl: string; tenantId: string; ownerId: string;
    taskDigest: string; mandateDigest: string; challengeNonce: string;
  };
  const ownerMandateSignature = metadata.tomanMandateSignature as Record<string, unknown>;
  const decidedAt = new Date().toISOString();
  const ownerMandateSignatureDigest = createHash("sha256")
    .update(stableJson(ownerMandateSignature)).digest("hex");
  const message = stableJson({
    domain: "TOMAN-A2A-MANDATE-DECISION-V1",
    protocolVersion: 1,
    decision,
    remoteAgentId: challenge.remoteAgentId,
    remoteAgentBaseUrl: challenge.remoteAgentBaseUrl,
    tenantId: challenge.tenantId,
    ownerId: challenge.ownerId,
    remoteTaskId,
    taskDigest: challenge.taskDigest,
    mandateDigest: challenge.mandateDigest,
    challengeNonce: challenge.challengeNonce,
    ownerMandateSignatureDigest,
    decidedAt
  });
  const signature = Buffer.from(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(message)
  )).toString("base64url");
  return {
    algorithm: "ECDSA-P256-SHA256",
    keyId: createHash("sha256").update(stableJson(publicKeyJwk)).digest("hex"),
    signature,
    decision,
    decidedAt
  };
}

test("required A2A Agent Card is verified by an administrator-pinned JWS key before delegation", async () => {
  const pair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const privateJwk = await webcrypto.subtle.exportKey("jwk", pair.privateKey);
  const exported = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
  const publicKeyJwk = {
    kty: "EC" as const, crv: "P-256" as const, x: exported.x!, y: exported.y!
  };
  const keyId = createHash("sha256").update(stableJson(publicKeyJwk)).digest("hex");
  const unsignedCard = {
    name: "Partner Agent",
    description: "Test counterparty",
    version: "1.0.0",
    supportedInterfaces: [{ url: entry.baseUrl, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "contract-review", name: "Contract review", description: "Reviews draft contracts", tags: [], examples: [] }]
  };
  const signedCard = await generateAgentCardSignature(
    privateJwk as never, { alg: "ES256", typ: "JOSE", kid: keyId }
  )(unsignedCard as never);
  let sendCalls = 0;
  const client = {
    getAgentCard: async () => signedCard,
    sendMessage: async () => {
      sendCalls += 1;
      return remoteTask(TaskState.TASK_STATE_SUBMITTED, "task sent to trusted card");
    },
    getTask: async () => remoteTask(TaskState.TASK_STATE_WORKING, "progress"),
    cancelTask: async () => remoteTask(TaskState.TASK_STATE_CANCELED, "cancelled")
  };
  const service = new RemoteA2AService(JSON.stringify([{
    ...entry, agentCardVerificationPublicKeyJwk: publicKeyJwk, agentCardSignatureRequired: true
  }]), { AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret" }, new MemoryAgentStore(),
  async () => client);
  const mandate = testMandate();
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent", task: "Review this draft contract.", mandate
  });
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent", task: "Review this draft contract.",
    confirmExternalDataSharing: true, confirmMandate: true, mandate,
    mandateNonce: signed.mandateNonce, ownerSignature: signed.ownerSignature
  });
  assert.equal(sendCalls, 1);
  assert.equal(delegated.agentCardVerification?.algorithm, "A2A-JWS");
  assert.equal(delegated.agentCardVerification?.keyId, keyId);
  assert.equal(delegated.agentCardVerification?.endpoint, entry.baseUrl);
  assert.match(delegated.agentCardVerification?.signedPayloadDigest ?? "", /^[0-9a-f]{64}$/);
});

test("A2A browser handoff is tenant-bound, short-lived and consumable exactly once", async () => {
  const store = new MemoryAgentStore();
  const service = new RemoteA2AService(JSON.stringify([entry]), {}, store);
  const handoff = await service.createOwnerSigningHandoff(actor, {
    integrationId: "partner-agent",
    task: "Review the draft agreement and identify termination risks.",
    mandate: testMandate()
  });
  assert.match(handoff.handoffToken, /^[A-Za-z0-9_-]{43}$/);
  assert.match(handoff.handoffId, /^[0-9a-f]{64}$/);
  assert.ok(Date.parse(handoff.expiresAt) > Date.now());
  const storedBeforeConsume = await store.get<Record<string, unknown>>(
    actor.tenantId, actor.subject, "a2a-delegation-handoff", handoff.handoffId
  );
  assert.equal(JSON.stringify(storedBeforeConsume).includes(handoff.handoffToken), false);
  assert.equal((await service.getOwnerSigningHandoffStatus(actor, handoff.handoffId)).status, "awaiting_owner_review");
  const otherOwner = { ...actor, subject: "different-user" };
  await assert.rejects(
    () => service.consumeOwnerSigningHandoff(otherOwner, handoff.handoffToken),
    /A2A_HANDOFF_NOT_FOUND/
  );
  const consumed = await service.consumeOwnerSigningHandoff(actor, handoff.handoffToken);
  assert.equal(consumed.handoffId, handoff.handoffId);
  assert.equal(consumed.integrationId, "partner-agent");
  assert.equal(consumed.task, "Review the draft agreement and identify termination risks.");
  assert.equal(consumed.mandate.purpose, testMandate().purpose);
  const scrubbedHandoff = await store.get<Record<string, unknown>>(
    actor.tenantId, actor.subject, "a2a-delegation-handoff", handoff.handoffId
  );
  assert.equal(scrubbedHandoff?.task, undefined);
  assert.equal(scrubbedHandoff?.mandate, undefined);
  assert.match(String(scrubbedHandoff?.taskDigest), /^[0-9a-f]{64}$/);
  assert.equal((await service.getOwnerSigningHandoffStatus(actor, handoff.handoffId)).status, "awaiting_delegation");
  await assert.rejects(
    () => service.consumeOwnerSigningHandoff(actor, handoff.handoffToken),
    /A2A_HANDOFF_ALREADY_CONSUMED/
  );
  const delegationId = randomUUID();
  const expectedTaskDigest = createHash("sha256").update(JSON.stringify({
    integrationId: "partner-agent",
    skillId: null,
    task: "Review the draft agreement and identify termination risks."
  })).digest("hex");
  await store.put(actor.tenantId, actor.subject, "remote-a2a-delegation", delegationId, {
    id: delegationId,
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    integrationId: "partner-agent",
    taskDigest: expectedTaskDigest,
    mandateStatus: "owner_signed",
    mandateSignature: { algorithm: "ECDSA-P256-SHA256", keyId: "b".repeat(64), nonce: randomUUID(), signature: "test", signedAt: new Date().toISOString(), signedPayloadDigest: "c".repeat(64) }
  });
  await service.recordOwnerSigningHandoffResult(actor, handoff.handoffId, delegationId);
  const status = await service.getOwnerSigningHandoffStatus(actor, handoff.handoffId);
  assert.equal(status.status, "submitted");
  assert.equal(status.delegationId, delegationId);
  await assert.rejects(
    () => service.recordOwnerSigningHandoffResult(actor, handoff.handoffId, delegationId),
    /A2A_HANDOFF_RESULT_ALREADY_RECORDED/
  );
  const records = await store.list(actor.tenantId, actor.subject, "a2a-delegation-handoff-consumed");
  assert.equal(records.length, 1);

  const expiredHandoff = await service.createOwnerSigningHandoff(actor, {
    integrationId: "partner-agent",
    task: "This expired draft should be scrubbed.",
    mandate: testMandate()
  });
  const expiredRecord = await store.get<Record<string, unknown>>(
    actor.tenantId, actor.subject, "a2a-delegation-handoff", expiredHandoff.handoffId
  );
  assert.ok(expiredRecord);
  await store.put(actor.tenantId, actor.subject, "a2a-delegation-handoff", expiredHandoff.handoffId, {
    ...expiredRecord,
    expiresAt: new Date(Date.now() - 1_000).toISOString()
  });
  await service.createOwnerSigningHandoff(actor, {
    integrationId: "partner-agent",
    task: "Create another handoff and trigger expired payload cleanup.",
    mandate: testMandate()
  });
  const expiredScrubbed = await store.get<Record<string, unknown>>(
    actor.tenantId, actor.subject, "a2a-delegation-handoff", expiredHandoff.handoffId
  );
  assert.equal(expiredScrubbed?.task, undefined);
  assert.equal(expiredScrubbed?.mandate, undefined);
  assert.equal((await service.getOwnerSigningHandoffStatus(actor, expiredHandoff.handoffId)).status, "expired");
});

test("A2A live preflight fails closed when the remote bearer credential is absent", async () => {
  const service = new RemoteA2AService(JSON.stringify([{
    ...entry,
    mandateAcceptancePublicKeyJwk: { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "B".repeat(43) },
    mandateAcceptanceRequired: true,
    agentCardVerificationPublicKeyJwk: { kty: "EC", crv: "P-256", x: "C".repeat(43), y: "D".repeat(43) },
    agentCardSignatureRequired: true
  }]), {}, new MemoryAgentStore());
  const result = await service.preflight(actor, "partner-agent");
  assert.equal(result.ready, false);
  assert.equal(result.remoteCardRetrieved, false);
  assert.equal(result.agentCardSignature, "unreachable");
  assert.ok(result.blockers.includes("REMOTE_AGENT_CREDENTIAL_MISSING"));
  assert.ok(result.blockers.includes("SIGNED_MANDATE_ACCEPTANCE_NOT_ENFORCED") === false);
  assert.ok(result.blockers.includes("SIGNED_AGENT_CARD_NOT_ENFORCED") === false);
});

test("A2A preflight verifies a pinned live Agent Card and bilateral acceptance configuration", async () => {
  const signer = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const acceptance = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const privateJwk = await webcrypto.subtle.exportKey("jwk", signer.privateKey);
  const signerPublic = await webcrypto.subtle.exportKey("jwk", signer.publicKey);
  const acceptancePublic = await webcrypto.subtle.exportKey("jwk", acceptance.publicKey);
  const cardJwk = { kty: "EC" as const, crv: "P-256" as const, x: signerPublic.x!, y: signerPublic.y! };
  const acceptanceJwk = { kty: "EC" as const, crv: "P-256" as const, x: acceptancePublic.x!, y: acceptancePublic.y! };
  const cardKeyId = createHash("sha256").update(stableJson(cardJwk)).digest("hex");
  const card = await generateAgentCardSignature(
    privateJwk as never, { alg: "ES256", typ: "JOSE", kid: cardKeyId }
  )({
    name: "Partner Agent", description: "Live partner preflight fixture", version: "1.0.0",
    supportedInterfaces: [{ url: entry.baseUrl, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: true, stateTransitionHistory: false },
    defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
    skills: [{ id: "contract-review", name: "Contract review", description: "Reviews contracts", tags: [], examples: [] }]
  } as never);
  const client = {
    getAgentCard: async () => card,
    sendMessage: async () => { throw new Error("preflight must not submit a task"); },
    getTask: async () => { throw new Error("preflight must not read tasks"); },
    cancelTask: async () => { throw new Error("preflight must not cancel tasks"); }
  };
  const service = new RemoteA2AService(JSON.stringify([{
    ...entry,
    mandateAcceptancePublicKeyJwk: acceptanceJwk,
    mandateAcceptanceRequired: true,
    agentCardVerificationPublicKeyJwk: cardJwk,
    agentCardSignatureRequired: true
  }]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "test-token",
    AGENT_PUBLIC_BASE_URL: "https://toman.example.com"
  }, new MemoryAgentStore(), async () => client);
  const result = await service.preflight(actor, "partner-agent");
  assert.equal(result.ready, true);
  assert.equal(result.remoteCardRetrieved, true);
  assert.equal(result.agentCardSignature, "verified");
  assert.equal(result.mandateAcceptance, "required_and_pinned");
  assert.equal(result.pushNotifications, "supported");
  assert.deepEqual(result.blockers, []);
});

test("required A2A Agent Card rejects a signature from a key that is not pinned before sending task data", async () => {
  const signer = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const wrongPinned = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const signerPrivateJwk = await webcrypto.subtle.exportKey("jwk", signer.privateKey);
  const signerPublic = await webcrypto.subtle.exportKey("jwk", signer.publicKey);
  const wrongPublic = await webcrypto.subtle.exportKey("jwk", wrongPinned.publicKey);
  const signerJwk = { kty: "EC" as const, crv: "P-256" as const, x: signerPublic.x!, y: signerPublic.y! };
  const pinnedJwk = { kty: "EC" as const, crv: "P-256" as const, x: wrongPublic.x!, y: wrongPublic.y! };
  const signerKeyId = createHash("sha256").update(stableJson(signerJwk)).digest("hex");
  const card = await generateAgentCardSignature(
    signerPrivateJwk as never, { alg: "ES256", typ: "JOSE", kid: signerKeyId }
  )({
    name: "Partner Agent", description: "Test counterparty", version: "1.0.0",
    supportedInterfaces: [{ url: entry.baseUrl, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
    skills: [{ id: "contract-review", name: "Contract review", description: "Reviews contracts", tags: [], examples: [] }]
  } as never);
  let sendCalls = 0;
  const client = {
    getAgentCard: async () => card,
    sendMessage: async () => {
      sendCalls += 1;
      return remoteTask(TaskState.TASK_STATE_SUBMITTED, "must never be sent");
    },
    getTask: async () => remoteTask(TaskState.TASK_STATE_WORKING, "progress"),
    cancelTask: async () => remoteTask(TaskState.TASK_STATE_CANCELED, "cancelled")
  };
  const service = new RemoteA2AService(JSON.stringify([{
    ...entry, agentCardVerificationPublicKeyJwk: pinnedJwk, agentCardSignatureRequired: true
  }]), { AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret" }, new MemoryAgentStore(),
  async () => client);
  const mandate = testMandate();
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent", task: "Review this draft contract.", mandate
  });
  await assert.rejects(() => service.delegate(actor, {
    integrationId: "partner-agent", task: "Review this draft contract.",
    confirmExternalDataSharing: true, confirmMandate: true, mandate,
    mandateNonce: signed.mandateNonce, ownerSignature: signed.ownerSignature
  }));
  assert.equal(sendCalls, 0);
});

test("required A2A mandate is accepted only with a fresh task-bound counterparty signature", async () => {
  const store = new MemoryAgentStore();
  const counterparty = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await webcrypto.subtle.exportKey("jwk", counterparty.publicKey);
  const publicKeyJwk = {
    kty: "EC" as const, crv: "P-256" as const, x: exported.x!, y: exported.y!
  };
  let refreshed: Record<string, unknown> = remoteTask(TaskState.TASK_STATE_WORKING, "verified progress");
  const client = {
    getAgentCard: async () => ({ skills: [{ id: "contract-review", name: "Contract review" }] }),
    sendMessage: async (request: SendMessageRequest) => {
      const proof = await signCounterpartyDecision(counterparty.privateKey, publicKeyJwk, request, "accept");
      refreshed = {
        ...remoteTask(TaskState.TASK_STATE_WORKING, "verified progress"),
        metadata: { tomanMandateAcceptance: proof }
      };
      return {
        ...remoteTask(TaskState.TASK_STATE_SUBMITTED, "accepted after proof"),
        metadata: { tomanMandateAcceptance: proof }
      };
    },
    getTask: async () => refreshed,
    cancelTask: async () => remoteTask(TaskState.TASK_STATE_CANCELED, "cancelled")
  };
  const service = new RemoteA2AService(JSON.stringify([{
    ...entry,
    mandateAcceptancePublicKeyJwk: publicKeyJwk,
    mandateAcceptanceRequired: true
  }]), { AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret" }, store,
  async () => client);
  const mandate = testMandate();
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent", task: "Review this draft contract.", mandate
  });
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
  });
  assert.equal(delegated.counterpartyAcceptanceRequired, true);
  assert.equal(delegated.counterpartyAcceptanceStatus, "accepted");
  assert.equal(delegated.counterpartyAcceptance?.decision, "accept");
  assert.equal(delegated.outputText.join(""), "accepted after proof");

  const refreshedTask = await service.refreshTask(actor, delegated.id);
  assert.equal(refreshedTask.counterpartyAcceptanceStatus, "accepted");
  assert.equal(refreshedTask.counterpartyAcceptance?.decision, "accept");
  assert.equal(refreshedTask.outputText.join(""), "verified progress");
  const persisted = await store.get<Record<string, unknown>>(
    actor.tenantId, actor.subject, "remote-a2a-delegation", delegated.id
  );
  assert.equal(persisted?.counterpartyAcceptanceStatus, "accepted");
  assert.equal((persisted?.counterpartyAcceptance as { decision?: string })?.decision, "accept");
});

test("required A2A mandate fails closed and requests remote cancellation when acceptance is missing", async () => {
  const store = new MemoryAgentStore();
  const counterparty = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await webcrypto.subtle.exportKey("jwk", counterparty.publicKey);
  const publicKeyJwk = {
    kty: "EC" as const, crv: "P-256" as const, x: exported.x!, y: exported.y!
  };
  let cancelCalls = 0, pushCalls = 0;
  const client = {
    getAgentCard: async () => ({
      skills: [{ id: "contract-review", name: "Contract review" }],
      capabilities: { pushNotifications: true }
    }),
    sendMessage: async () => remoteTask(TaskState.TASK_STATE_SUBMITTED, "must not be ingested"),
    getTask: async () => remoteTask(TaskState.TASK_STATE_WORKING, "must not be ingested"),
    cancelTask: async () => {
      cancelCalls += 1;
      return remoteTask(TaskState.TASK_STATE_CANCELED, "cancelled remotely");
    },
    createTaskPushNotificationConfig: async () => { pushCalls += 1; return {}; }
  };
  const service = new RemoteA2AService(JSON.stringify([{
    ...entry,
    mandateAcceptancePublicKeyJwk: publicKeyJwk,
    mandateAcceptanceRequired: true
  }]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret",
    AGENT_PUBLIC_BASE_URL: "https://toman.example.com"
  }, store, async () => client);
  const mandate = testMandate();
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent", task: "Review this draft contract.", mandate
  });
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
  });
  assert.equal(delegated.counterpartyAcceptanceStatus, "missing");
  assert.equal(delegated.stateCategory, "canceled");
  assert.deepEqual(delegated.outputText, []);
  assert.equal(delegated.callbackConfigured, undefined);
  assert.equal(delegated.pushNotifications, "not_configured");
  assert.equal(cancelCalls, 1);
  assert.equal(pushCalls, 0);
});

test("required A2A mandate records a signed rejection and never ingests output", async () => {
  const counterparty = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await webcrypto.subtle.exportKey("jwk", counterparty.publicKey);
  const publicKeyJwk = {
    kty: "EC" as const, crv: "P-256" as const, x: exported.x!, y: exported.y!
  };
  let cancelCalls = 0;
  const client = {
    getAgentCard: async () => ({ skills: [{ id: "contract-review", name: "Contract review" }] }),
    sendMessage: async (request: SendMessageRequest) => ({
      ...remoteTask(TaskState.TASK_STATE_SUBMITTED, "rejected output"),
      metadata: {
        tomanMandateAcceptance: await signCounterpartyDecision(
          counterparty.privateKey, publicKeyJwk, request, "reject"
        )
      }
    }),
    getTask: async () => remoteTask(TaskState.TASK_STATE_WORKING, "not authorized"),
    cancelTask: async () => {
      cancelCalls += 1;
      return remoteTask(TaskState.TASK_STATE_CANCELED, "canceled");
    }
  };
  const service = new RemoteA2AService(JSON.stringify([{
    ...entry,
    mandateAcceptancePublicKeyJwk: publicKeyJwk,
    mandateAcceptanceRequired: true
  }]), { AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret" }, new MemoryAgentStore(),
  async () => client);
  const mandate = testMandate();
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent", task: "Review this draft contract.", mandate
  });
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
  });
  assert.equal(delegated.counterpartyAcceptanceStatus, "rejected");
  assert.equal(delegated.counterpartyAcceptance?.decision, "reject");
  assert.deepEqual(delegated.outputText, []);
  assert.equal(cancelCalls, 1);
});

test("MemoryAgentStore rotates callback credentials with a version CAS and rejects old callbacks", async () => {
  const store = new MemoryAgentStore();
  const tenantId = "tenant-callback-rotation";
  const ownerId = "owner-callback-rotation";
  const delegationId = randomUUID();
  const callbackId = randomUUID();
  const remoteTaskId = "remote-task-rotation";
  const mandateDigest = createHash("sha256").update("mandate").digest("hex");
  await store.put(tenantId, ownerId, "remote-a2a-delegation", delegationId, {
    id: delegationId, tenantId, ownerId, remoteTaskId, callbackId, mandateDigest,
    mandateStatus: "owner_signed", callbackCredentialVersion: 1,
    callbackCredentialStatus: "active", callbackConfigured: true,
    pushNotifications: "configured", outputText: []
  });
  await store.put("__system__", "__system__", "remote-a2a-callback-route", callbackId, {
    id: callbackId, tenantId, ownerId, delegationId, remoteTaskId,
    tokenHash: "aa".repeat(32), credentialVersion: 1, credentialStatus: "active"
  });
  const audit = (eventType: string, value: string) => ({
    id: randomUUID(), tenantId, actorId: ownerId, agentId: "remote-a2a",
    eventType, targetId: delegationId,
    inputDigest: createHash("sha256").update(value).digest("hex"),
    outcome: "success" as const, createdAt: new Date().toISOString()
  });
  const rotationInput = (value: string) => ({
    tenantId, ownerId, delegationId, callbackId, expectedRemoteTaskId: remoteTaskId,
    expectedCredentialVersion: 1,
    nextTokenHash: createHash("sha256").update(value).digest("hex"),
    rotatedAt: new Date().toISOString(),
    audit: audit("a2a.callback_credential.rotated", value)
  });
  const rotations = await Promise.all([
    store.rotateRemoteA2ACallbackCredential(rotationInput("first new callback secret")),
    store.rotateRemoteA2ACallbackCredential(rotationInput("second new callback secret"))
  ]);
  assert.equal(rotations.filter((value) => value.status === "rotated").length, 1);
  assert.equal(rotations.filter((value) => value.status === "conflict").length, 1);
  const route = await store.get<Record<string, unknown>>(
    "__system__", "__system__", "remote-a2a-callback-route", callbackId
  );
  const delegation = await store.get<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-delegation", delegationId
  );
  assert.equal(route?.credentialVersion, 2);
  assert.equal(route?.credentialStatus, "active");
  assert.notEqual(route?.tokenHash, "aa".repeat(32));
  assert.equal(delegation?.callbackCredentialVersion, 2);
  assert.equal(delegation?.callbackCredentialStatus, "active");

  const callbackInput = (version: number, event: string) => ({
    tenantId, ownerId, delegationId, expectedRemoteTaskId: remoteTaskId,
    eventId: createHash("sha256").update(event).digest("hex"),
    eventDigest: createHash("sha256").update(event).digest("hex"),
    eventType: "statusUpdate", credentialVersion: version,
    receivedAt: new Date().toISOString(),
    patch: { state: "TASK_STATE_WORKING", stateCategory: "working" },
    audit: audit("a2a.remote_task.callback_received", event)
  });
  assert.equal(
    await store.commitRemoteA2ACallback(callbackInput(1, "old-version-callback")),
    "credential_rotated"
  );
  assert.equal(
    await store.commitRemoteA2ACallback(callbackInput(2, "current-version-callback")),
    "applied"
  );

  const revokedAt = new Date().toISOString();
  assert.equal(await store.revokeRemoteA2AMandate({
    tenantId, ownerId, delegationId, expectedMandateDigest: mandateDigest, revokedAt,
    revocation: {
      keyId: createHash("sha256").update("owner-key").digest("hex"),
      signature: "A".repeat(86),
      signedPayloadDigest: createHash("sha256").update("revocation").digest("hex")
    },
    audit: audit("a2a.mandate.revoked", "revoke")
  }), "revoked");
  const revoked = await store.get<Record<string, unknown>>(
    tenantId, ownerId, "remote-a2a-delegation", delegationId
  );
  assert.equal(revoked?.callbackCredentialStatus, "revoked");
  assert.equal(revoked?.pushNotifications, "revoked");
  assert.equal(await store.get(
    "__system__", "__system__", "remote-a2a-callback-route", callbackId
  ), undefined);
});

test("remote A2A agent registry is tenant-scoped and does not expose token references", async () => {
  const service = new RemoteA2AService(JSON.stringify([
    entry,
    { ...entry, id: "other-agent", tenantId: "tenant-b", name: "Other Tenant Agent" }
  ]), {}, new MemoryAgentStore());
  const listed = await service.list(actor);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, "partner-agent");
  assert.equal(JSON.stringify(listed).includes("tokenEnv"), false);
  assert.equal((await service.list({ ...actor, tenantId: "tenant-b" }))[0]?.id, "other-agent");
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
    confirmExternalDataSharing: false,
    confirmMandate: false,
    mandate: testMandate(),
    mandateNonce: randomUUID(),
    ownerSignature: { keyId: "0".repeat(64), signature: "A".repeat(86) },
  }), /A2A_EXTERNAL_SHARING_CONSENT_REQUIRED/);
  await assert.rejects(() => service.delegate({ ...actor, scopes: [] }, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate: testMandate(),
    mandateNonce: randomUUID(),
    ownerSignature: { keyId: "0".repeat(64), signature: "A".repeat(86) },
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
    mandate: testMandate(),
    mandateNonce: randomUUID(),
    ownerSignature: { keyId: "0".repeat(64), signature: "A".repeat(86) },
  }), /REMOTE_A2A_AGENT_NOT_FOUND_OR_DISABLED/);
});

test("remote A2A registry accepts localhost endpoints for local testing", async () => {
  const service = new RemoteA2AService(JSON.stringify([
    { ...entry, baseUrl: "http://127.0.0.1:41241" }
  ]), {}, new MemoryAgentStore());
  assert.equal((await service.list(actor)).length, 1);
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
  const mandate = testMandate();
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    mandate
  });
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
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

  const mandate = testMandate();
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    skillId: "contract-review",
    mandate
  });
  await assert.rejects(() => service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review a different agreement.",
    skillId: "contract-review",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
  }), /A2A_MANDATE_OWNER_SIGNATURE_INVALID/);
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    skillId: "contract-review",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
  });
  assert.equal(sent, 1);
  await assert.rejects(() => service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    skillId: "contract-review",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
  }), /A2A_MANDATE_SIGNATURE_REPLAYED/);
  assert.equal(sent, 1, "replayed owner mandate must not resubmit to the remote agent");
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


test("A2A delegation requires an owner-confirmed limited mandate and rejects unsafe scopes", async () => {
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret"
  }, new MemoryAgentStore(), async () => {
    throw new Error("NETWORK_SHOULD_NOT_RUN");
  });
  await assert.rejects(() => service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this agreement.",
    confirmExternalDataSharing: true,
    confirmMandate: false,
    mandate: testMandate(),
    mandateNonce: randomUUID(),
    ownerSignature: { keyId: "0".repeat(64), signature: "A".repeat(86) },
  }), /A2A_MANDATE_CONFIRMATION_REQUIRED/);
  await assert.rejects(() => service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this agreement.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate: { ...testMandate(), expiresAt: new Date(Date.now() + 10_000).toISOString() },
    mandateNonce: randomUUID(),
    ownerSignature: { keyId: "0".repeat(64), signature: "A".repeat(86) },
  }), /A2A_MANDATE_EXPIRY_OUT_OF_RANGE/);
  await assert.rejects(() => service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this agreement.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate: { ...testMandate(), allowedOutputs: ["analysis", "payments"] },
    mandateNonce: randomUUID(),
    ownerSignature: { keyId: "0".repeat(64), signature: "A".repeat(86) },
  }), /Invalid option/);
});

test("A2A push callbacks use task-scoped Bearer auth, atomic replay protection and monotonic status", async () => {
  const store = new MemoryAgentStore();
  let pushConfig: TaskPushNotificationConfig | undefined;
  const client = {
    getAgentCard: async () => ({
      skills: [{ id: "contract-review", name: "Contract review" }],
      capabilities: { pushNotifications: true }
    }),
    sendMessage: async () => remoteTask(TaskState.TASK_STATE_SUBMITTED, "Accepted."),
    createTaskPushNotificationConfig: async (config: TaskPushNotificationConfig) => {
      pushConfig = config;
      return config;
    },
    getTask: async () => remoteTask(TaskState.TASK_STATE_WORKING, "Polling output."),
    cancelTask: async () => remoteTask(TaskState.TASK_STATE_CANCELED, "Canceled.")
  };
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret",
    AGENT_PUBLIC_BASE_URL: "https://agent-api.example.com"
  }, store, async () => client);

  const mandate = testMandate(500);
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    mandate
  });
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
  });
  assert.equal(delegated.pushNotifications, "configured");
  assert.equal(delegated.callbackConfigured, true);
  assert.equal(delegated.mandateStatus, "owner_signed");
  assert.equal(delegated.mandateSignature?.algorithm, "ECDSA-P256-SHA256");
  assert.equal(delegated.mandateSignature?.keyId, signed.keyId);
  await assert.rejects(() => service.registerOwnerSigningKey(actor, {
    challengeId: signed.challengeId,
    publicKeyJwk: signed.publicKeyJwk,
    proofSignature: signed.proofSignature
  }), /A2A_OWNER_KEY_CHALLENGE_USED/);
  assert.match(pushConfig?.url ?? "", /^https:\/\/agent-api\.example\.com\/v1\/integrations\/a2a\/callbacks\//);
  assert.equal(pushConfig?.authentication?.scheme, "Bearer");
  const callbackToken = pushConfig?.authentication?.credentials ?? "";
  assert.ok(callbackToken.length >= 40);
  assert.equal(pushConfig?.token, delegated.callbackId);

  const route = await store.get<Record<string, unknown>>(
    "__system__", "__system__", "remote-a2a-callback-route", delegated.callbackId!
  );
  assert.ok(route);
  assert.equal(typeof route.tokenHash, "string");
  assert.equal(JSON.stringify(route).includes(callbackToken), false);
  assert.equal(JSON.stringify(await store.get(
    actor.tenantId, actor.subject, "remote-a2a-delegation", delegated.id
  )).includes(callbackToken), false);

  const firstTimestamp = new Date(Date.now()).toISOString();
  const statusEvent = {
    payload: {
      statusUpdate: {
        taskId: delegated.remoteTaskId,
        status: { state: "TASK_STATE_WORKING", timestamp: firstTimestamp }
      }
    }
  };
  await assert.rejects(
    () => service.receiveCallback(delegated.callbackId!, "Bearer wrong-token", statusEvent),
    /REMOTE_A2A_CALLBACK_UNAUTHORIZED/
  );
  const applied = await service.receiveCallback(delegated.callbackId!, `Bearer ${callbackToken}`, statusEvent);
  assert.equal(applied.status, "applied");
  const duplicate = await service.receiveCallback(delegated.callbackId!, `Bearer ${callbackToken}`, statusEvent);
  assert.equal(duplicate.status, "duplicate");
  assert.equal((await service.getTask(actor, delegated.id)).stateCategory, "working");

  const staleEvent = {
    payload: {
      statusUpdate: {
        taskId: delegated.remoteTaskId,
        status: { state: "TASK_STATE_SUBMITTED", timestamp: new Date(Date.now() - 10_000).toISOString() }
      }
    }
  };
  const stale = await service.receiveCallback(delegated.callbackId!, `Bearer ${callbackToken}`, staleEvent);
  assert.equal(stale.status, "stale");
  assert.equal((await service.getTask(actor, delegated.id)).stateCategory, "working");

  const artifactEvent = {
    payload: {
      artifactUpdate: {
        taskId: delegated.remoteTaskId,
        append: true,
        artifact: {
          artifactId: "draft-1",
          parts: [{ text: "A".repeat(300) }]
        }
      }
    }
  };
  const artifactResult = await service.receiveCallback(delegated.callbackId!, `Bearer ${callbackToken}`, artifactEvent);
  assert.equal(artifactResult.status, "applied");
  const nextArtifactEvent = {
    payload: {
      artifactUpdate: {
        taskId: delegated.remoteTaskId,
        append: true,
        artifact: {
          artifactId: "draft-2",
          parts: [{ text: "B".repeat(300) }]
        }
      }
    }
  };
  const nextArtifactResult = await service.receiveCallback(
    delegated.callbackId!, `Bearer ${callbackToken}`, nextArtifactEvent
  );
  assert.equal(nextArtifactResult.status, "applied");
  const current = await service.getTask(actor, delegated.id);
  const cumulativeOutput = current.outputText.join("");
  assert.equal(cumulativeOutput.length, 500);
  assert.equal(cumulativeOutput, "Accepted." + "A".repeat(300) + "B".repeat(191));
  assert.equal(current.trust, "untrusted_external_agent_content");
  assert.equal(store.auditEvents().filter((event) => event.eventType.startsWith("a2a.remote_task.callback")).length, 4);

  const revokedAt = new Date().toISOString();
  const revocationMessage = stableJson({
    domain: "TOMAN-A2A-MANDATE-REVOCATION-V1",
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    delegationId: delegated.id,
    mandateDigest: current.mandateDigest,
    revokedAt
  });
  const revocationSignature = Buffer.from(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signed.privateKey,
    new TextEncoder().encode(revocationMessage)
  )).toString("base64url");
  const revoked = await service.revokeMandate(actor, delegated.id, {
    keyId: signed.keyId,
    signature: revocationSignature,
    revokedAt
  });
  assert.equal(revoked.mandateStatus, "revoked");
  assert.equal(revoked.mandateRevocation?.signedPayloadDigest,
    createHash("sha256").update(revocationMessage).digest("hex"));
  assert.equal(store.auditEvents().filter((event) => event.eventType === "a2a.mandate.revoked").length, 1);
  assert.equal(revoked.callbackConfigured, false);
  assert.equal(revoked.pushNotifications, "revoked");
  assert.equal(await store.get(
    "__system__", "__system__", "remote-a2a-callback-route", delegated.callbackId!
  ), undefined, "revocation must delete the task-scoped callback credential route");
  const priorOutput = revoked.outputText.join("");
  const refreshedAfterRevocation = await service.refreshTask(actor, delegated.id);
  assert.equal(refreshedAfterRevocation.mandateStatus, "revoked");
  assert.equal(refreshedAfterRevocation.stateCategory, "working");
  assert.equal(refreshedAfterRevocation.outputText.join(""), priorOutput,
    "polling after revocation may reconcile state but cannot ingest new content");
  await assert.rejects(
    () => service.receiveCallback(delegated.callbackId!, `Bearer ${callbackToken}`, statusEvent),
    /REMOTE_A2A_CALLBACK_NOT_FOUND/
  );

  // Local authority revocation is separate from stopping work at the remote agent.
  const remotelyCanceled = await service.cancelTask(actor, delegated.id, true);
  assert.equal(remotelyCanceled.stateCategory, "canceled");
  assert.equal(remotelyCanceled.mandateStatus, "revoked");
});



test("legacy A2A delegations remain readable and pollable without fabricated mandate fields", async () => {
  const store = new MemoryAgentStore();
  const legacyId = "legacy-delegation-1";
  await store.put(actor.tenantId, actor.subject, "remote-a2a-delegation", legacyId, {
    id: legacyId,
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    integrationId: entry.id,
    remoteAgentName: entry.name,
    remoteTaskId: "remote-task-1",
    remoteContextId: "remote-context-1",
    resourceType: "task",
    state: "TASK_STATE_WORKING",
    stateCategory: "working",
    taskDigest: "legacy-digest",
    outputText: [],
    trust: "untrusted_external_agent_content",
    sharingConsent: "explicitly_confirmed",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "secret"
  }, store, async () => ({
    getAgentCard: async () => ({ skills: [{ id: "contract-review", name: "Contract review" }] }),
    sendMessage: async () => remoteTask(TaskState.TASK_STATE_SUBMITTED, "Not used."),
    getTask: async () => remoteTask(TaskState.TASK_STATE_COMPLETED, "Legacy output."),
    cancelTask: async () => remoteTask(TaskState.TASK_STATE_CANCELED, "Not used.")
  }));
  const listed = (await service.listTasks(actor)).tasks[0]!;
  assert.equal(listed.id, legacyId);
  assert.equal(listed.mandate, undefined);
  const refreshed = await service.refreshTask(actor, legacyId);
  assert.equal(refreshed.stateCategory, "completed");
  assert.deepEqual(refreshed.outputText, ["Legacy output."]);
  assert.equal(refreshed.mandateStatus, undefined);
});


test("outbound A2A transport enforces origin, bearer auth and redirect policy", async () => {
  let captured: { url: string; authorization: string | null; redirect: RequestRedirect } | undefined;
  const fakeTransport = async (input: RequestInfo | URL, init: RequestInit, token: string) => {
    captured = {
      url: input instanceof Request ? input.url : String(input),
      authorization: `Bearer ${token}`,
      redirect: init.redirect ?? "follow"
    };
    assert.equal(init.redirect, "error");
    return new Response("ok", { status: 200 });
  };
  const outbound = createRemoteA2AAuthenticatedFetch(
    "https://agent.example.com/rpc", "test-secret", 30_000, fakeTransport
  );
  const response = await outbound("https://agent.example.com/rpc", { method: "POST" });
  assert.equal(response.status, 200);
  assert.equal(captured?.url, "https://agent.example.com/rpc");
  assert.equal(captured?.authorization, "Bearer test-secret");
  assert.equal(captured?.redirect, "error");
  await assert.rejects(
    () => outbound("https://attacker.example.net/steal"),
    /REMOTE_A2A_CROSS_ORIGIN_REQUEST_BLOCKED/
  );
});

test("outbound A2A transport maps its deadline to a distinct timeout error", async () => {
  const fakeTransport = (_input: RequestInfo | URL, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  const outbound = createRemoteA2AAuthenticatedFetch(
    "https://agent.example.com/rpc", "test-secret", 10, fakeTransport
  );
  const pending = outbound("https://agent.example.com/rpc", { method: "POST" });
  const rejection = assert.rejects(() => pending, /REMOTE_A2A_REQUEST_TIMEOUT/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await rejection;
});

test("A2A outbound address policy rejects private, reserved and non-global destinations", async () => {
  for (const address of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1",
    "169.254.1.1", "100.64.0.1", "192.0.2.10", "198.51.100.2",
    "203.0.113.9", "224.0.0.1", "255.255.255.255", "::1", "fc00::1",
    "fe80::1", "::ffff:127.0.0.1", "2001:db8::1", "2002::1"
  ]) assert.equal(isPublicRemoteAddress(address), false, address);
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
    assert.equal(isPublicRemoteAddress(address), true, address);
  }
  await assert.rejects(
    () => resolvePinnedPublicAddress("agent.example.com", async () => [
      { address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }
    ]),
    /REMOTE_A2A_DNS_NON_PUBLIC_ADDRESS_BLOCKED/
  );
  const pinned = await resolvePinnedPublicAddress("agent.example.com", async () => [
    { address: "8.8.8.8", family: 4 }
  ]);
  assert.deepEqual(pinned, { address: "8.8.8.8", family: 4 });
  for (const address of ["2001:1::1", "2001:100::1"]) {
    assert.equal(isPublicRemoteAddress(address), false, address);
  }
  assert.equal(isPublicRemoteAddress("2001:4860:4860::8888"), true);

  await assert.rejects(
    () => resolvePinnedPublicAddress("slow.example.com", () =>
      new Promise(() => undefined), { timeoutMs: 5 }),
    /REMOTE_A2A_DNS_TIMEOUT/
  );
  const controller = new AbortController();
  const pending = resolvePinnedPublicAddress("abort.example.com", () =>
    new Promise(() => undefined), { signal: controller.signal, timeoutMs: 1_000 });
  controller.abort(new Error("REMOTE_A2A_REQUEST_ABORTED"));
  await assert.rejects(() => pending, /REMOTE_A2A_REQUEST_ABORTED/);
});


test("ambiguous A2A submission is durably journaled and the signed mandate cannot be replayed", async () => {
  const store = new MemoryAgentStore();
  let sendCalls = 0;
  const service = new RemoteA2AService(
    JSON.stringify([entry]),
    { AGENT_REMOTE_A2A_TOKEN_PARTNER: "test-secret" },
    store,
    async () => ({
      getAgentCard: async () => ({ skills: [{ id: "contract-review", name: "Contract review" }] }),
      sendMessage: async () => {
        sendCalls += 1;
        throw new Error("REMOTE_A2A_REQUEST_TIMEOUT");
      },
      getTask: async () => { throw new Error("No remote task id is known after timeout"); },
      cancelTask: async () => { throw new Error("No remote task id is known after timeout"); }
    })
  );
  const mandate = testMandate();
  const signed = await signMandateForTest(service, actor, {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    mandate
  });
  const request = {
    integrationId: "partner-agent",
    task: "Review this draft contract.",
    confirmExternalDataSharing: true,
    confirmMandate: true,
    mandate,
    mandateNonce: signed.mandateNonce,
    ownerSignature: signed.ownerSignature
  };
  await assert.rejects(
    () => service.delegate(actor, request),
    new RegExp(`REMOTE_A2A_SUBMISSION_OUTCOME_UNKNOWN:${signed.mandateNonce}`)
  );
  const attempt = await service.getSubmissionAttempt(actor, signed.mandateNonce);
  assert.equal(attempt.status, "submission_unknown");
  assert.equal(attempt.lastErrorCode, "REMOTE_A2A_REQUEST_TIMEOUT");
  assert.equal(attempt.messageId.length > 0, true);
  await assert.rejects(
    () => service.delegate(actor, request),
    /A2A_MANDATE_SIGNATURE_REPLAYED/
  );
  assert.equal(sendCalls, 1, "ambiguous sends must not be automatically duplicated");
});

test("A2A owner signing key rotation requires proofs from both old and proposed keys and is single-use", async () => {
  const store = new MemoryAgentStore();
  const service = new RemoteA2AService("[]", {}, store);
  const enrolled = await signMandateForTest(service, actor, {
    integrationId: "partner-agent", task: "Enroll owner key", mandate: testMandate()
  });
  const proposedPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await webcrypto.subtle.exportKey("jwk", proposedPair.publicKey);
  const proposedPublicKeyJwk = {
    kty: "EC" as const, crv: "P-256" as const, x: exported.x!, y: exported.y!
  };
  const challenge = await service.createOwnerSigningKeyRotationChallenge(actor, proposedPublicKeyJwk);
  const sign = async (key: CryptoKey) => Buffer.from(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(challenge.message)
  )).toString("base64url");
  const rotated = await service.rotateOwnerSigningKey(actor, {
    challengeId: challenge.challengeId,
    currentKeySignature: await sign(enrolled.privateKey),
    proposedKeySignature: await sign(proposedPair.privateKey)
  });
  assert.equal(rotated.previousKeyId, enrolled.keyId);
  assert.equal(rotated.keyId, challenge.proposedKeyId);
  const active = await service.getOwnerSigningKey(actor);
  assert.equal(active.configured, true);
  assert.equal(active.keyId, challenge.proposedKeyId);
  const historical = await store.get<{ keyId: string }>(
    actor.tenantId, actor.subject, "a2a-owner-signing-key-history", enrolled.keyId
  );
  assert.equal(historical?.keyId, enrolled.keyId, "old public key must remain available to revoke mandates signed before rotation");
  const oldProof = await sign(enrolled.privateKey);
  const newProof = await sign(proposedPair.privateKey);
  await assert.rejects(
    () => service.rotateOwnerSigningKey(actor, {
      challengeId: challenge.challengeId,
      currentKeySignature: oldProof,
      proposedKeySignature: newProof
    }),
    /A2A_OWNER_KEY_CHALLENGE_USED/
  );
});

test("A2A owner key rotation fails closed when either proof is invalid", async () => {
  const service = new RemoteA2AService("[]", {}, new MemoryAgentStore());
  const enrolled = await signMandateForTest(service, actor, {
    integrationId: "partner-agent", task: "Enroll owner key", mandate: testMandate()
  });
  const proposedPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await webcrypto.subtle.exportKey("jwk", proposedPair.publicKey);
  const challenge = await service.createOwnerSigningKeyRotationChallenge(actor, {
    kty: "EC", crv: "P-256", x: exported.x!, y: exported.y!
  });
  await assert.rejects(
    () => service.rotateOwnerSigningKey(actor, {
      challengeId: challenge.challengeId,
      currentKeySignature: enrolled.proofSignature,
      proposedKeySignature: enrolled.proofSignature
    }),
    /A2A_OWNER_KEY_CURRENT_PROOF_INVALID/
  );
  const active = await service.getOwnerSigningKey(actor);
  assert.equal(active.keyId, enrolled.keyId);
});

test("A2A mandate signed by a historical owner key remains revocable after key rotation", async () => {
  const store = new MemoryAgentStore();
  const client = {
    getAgentCard: async () => ({ skills: [{ id: "contract-review", name: "Contract review" }] }),
    sendMessage: async () => remoteTask(TaskState.TASK_STATE_SUBMITTED, "accepted"),
    getTask: async () => remoteTask(TaskState.TASK_STATE_WORKING, "working"),
    cancelTask: async () => remoteTask(TaskState.TASK_STATE_CANCELED, "canceled")
  };
  const service = new RemoteA2AService(JSON.stringify([entry]), {
    AGENT_REMOTE_A2A_TOKEN_PARTNER: "test-token"
  }, store, async () => client);
  const mandate = testMandate();
  const enrolled = await signMandateForTest(service, actor, {
    integrationId: "partner-agent", task: "Review an agreement", mandate
  });
  const delegated = await service.delegate(actor, {
    integrationId: "partner-agent", task: "Review an agreement",
    confirmExternalDataSharing: true, confirmMandate: true, mandate,
    mandateNonce: enrolled.mandateNonce, ownerSignature: enrolled.ownerSignature
  });
  const proposedPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await webcrypto.subtle.exportKey("jwk", proposedPair.publicKey);
  const challenge = await service.createOwnerSigningKeyRotationChallenge(actor, {
    kty: "EC", crv: "P-256", x: exported.x!, y: exported.y!
  });
  const sign = (key: CryptoKey) => signA2ATest(key, challenge.message);
  await service.rotateOwnerSigningKey(actor, {
    challengeId: challenge.challengeId,
    currentKeySignature: await sign(enrolled.privateKey),
    proposedKeySignature: await sign(proposedPair.privateKey)
  });
  const revokedAt = new Date().toISOString();
  const revocationMessage = stableJson({
    domain: "TOMAN-A2A-MANDATE-REVOCATION-V1",
    tenantId: actor.tenantId,
    ownerId: actor.subject,
    delegationId: delegated.id,
    mandateDigest: delegated.mandateDigest,
    revokedAt
  });
  const signature = await signA2ATest(enrolled.privateKey, revocationMessage);
  const revoked = await service.revokeMandate(actor, delegated.id, {
    keyId: enrolled.keyId, signature, revokedAt
  });
  assert.equal(revoked.mandateStatus, "revoked");
});

async function signA2ATest(privateKey: CryptoKey, message: string): Promise<string> {
  return Buffer.from(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(message)
  )).toString("base64url");
}


test("tenant A2A registry is visible per tenant but only active records are delegable", async () => {
  const store = new MemoryAgentStore();
  const keyPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const exported = await webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
  const pinnedKey = {
    kty: "EC" as const, crv: "P-256" as const, x: exported.x!, y: exported.y!
  };
  const registryOwnerId = "__tenant_a2a_registry__";
  const createdAt = new Date().toISOString();
  const registration = {
    id: "dynamic-partner",
    tenantId: actor.tenantId,
    ownerId: registryOwnerId,
    name: "Dynamic Partner",
    baseUrl: "https://dynamic-agent.example.com",
    tokenEnv: "AGENT_REMOTE_A2A_TOKEN_DYNAMIC",
    allowedSkills: ["contract-review"],
    mandateAcceptancePublicKeyJwk: pinnedKey,
    mandateAcceptanceRequired: true as const,
    agentCardVerificationPublicKeyJwk: pinnedKey,
    agentCardSignatureRequired: true as const,
    enabled: false,
    status: "registered_not_activated" as const,
    createdBy: actor.subject,
    createdAt,
    updatedAt: createdAt,
    revision: 1
  };
  assert.equal(await store.putIfAbsentWithAudit(
    actor.tenantId, registryOwnerId, "tenant-a2a-registration", registration.id, registration,
    {
      id: randomUUID(), tenantId: actor.tenantId, actorId: actor.subject,
      agentId: "a2a-registry", eventType: "a2a.registry.registered",
      targetId: registration.id, outcome: "success", createdAt
    }
  ), true);
  const service = new RemoteA2AService("[]", {}, store);
  const catalog = await service.list(actor);
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0]?.id, registration.id);
  assert.equal(catalog[0]?.enabled, false);
  const adminActor: Principal = {
    ...actor,
    scopes: [...actor.scopes, "a2a:admin"],
    roles: ["tenant_admin"]
  };
  await assert.rejects(
    () => service.preflightRegistered(actor, registration.id),
    /A2A_TENANT_ADMIN_REQUIRED/
  );
  const preflight = await service.preflightRegistered(adminActor, registration.id);
  assert.equal(preflight.ready, false);
  assert.ok(preflight.blockers.includes("REMOTE_AGENT_CREDENTIAL_MISSING"));
  const stillRegistered = await store.get<typeof registration>(
    actor.tenantId, "__tenant_a2a_registry__", "tenant-a2a-registration", registration.id
  );
  assert.equal(stillRegistered?.enabled, false);
  assert.equal(stillRegistered?.status, "registered_not_activated");
  await assert.rejects(
    () => service.createOwnerSigningHandoff(actor, {
      integrationId: registration.id,
      task: "Review a contract",
      mandate: testMandate()
    }),
    /REMOTE_A2A_AGENT_NOT_FOUND_OR_DISABLED/
  );

  const activatedAt = new Date().toISOString();
  const active = {
    ...registration,
    enabled: true,
    status: "active" as const,
    revision: 2,
    activatedAt,
    activatedBy: adminActor.subject,
    updatedAt: activatedAt
  };
  assert.equal(await store.compareAndSwapWithAudit(
    actor.tenantId, registryOwnerId, "tenant-a2a-registration", registration.id, 1, active,
    {
      id: randomUUID(), tenantId: actor.tenantId, actorId: adminActor.subject,
      agentId: "a2a-registry", eventType: "a2a.registry.activated",
      targetId: registration.id, outcome: "success", createdAt: activatedAt
    }
  ), true);
  const handoff = await service.createOwnerSigningHandoff(actor, {
    integrationId: registration.id,
    task: "Review a contract",
    mandate: testMandate()
  });
  assert.equal(handoff.handoffToken.length > 20, true);
  assert.equal((await service.list(actor))[0]?.enabled, true);

  const otherTenant: Principal = {
    ...actor,
    tenantId: "tenant-b"
  };
  assert.deepEqual(await service.list(otherTenant), []);
  await assert.rejects(
    () => service.createOwnerSigningHandoff(otherTenant, {
      integrationId: registration.id,
      task: "Review a contract",
      mandate: testMandate()
    }),
    /REMOTE_A2A_AGENT_NOT_FOUND_OR_DISABLED/
  );
});
