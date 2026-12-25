import { createHash, createPublicKey, verify } from "node:crypto";
import { expect, test } from "@playwright/test";

const API_BASE = "http://127.0.0.1:4173/api";
const ACCESS_TOKEN = "browser-e2e-access-token";

function keyIdFor(jwk) {
  // Matches the frontend's stable JSON serialization for the four public JWK fields.
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function verifyBrowserSignature(jwk, message, signature) {
  const key = createPublicKey({ key: jwk, format: "jwk" });
  return verify(
    "sha256",
    Buffer.from(message, "utf8"),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url")
  );
}

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body)
  });
}

test("owner key enrollment survives reload and rotates only with both browser-held keys", async ({ page }) => {
  let activeKeyId = null;
  let rotationChallenge = null;
  const publicKeys = new Map();
  const observedWrites = [];
  const challengeMessage =
    "TOMAN-A2A-OWNER-KEY-V1\n" +
    "tenant=tenant-browser-e2e\n" +
    "owner=owner-browser-e2e\n" +
    "nonce=one-time-enrollment-challenge";
  const allConfirmedDialogs = [];

  await page.route("**/agent-runtime-config.js", (route) => route.fulfill({
    status: 200,
    contentType: "application/javascript",
    body: `window.TOMAN_AGENT_CONFIG = { apiBaseUrl: "${API_BASE}", productName: "TOMAN AI E2E" };
window.TOMAN_AGENT_AUTH = { getAccessToken: async () => "${ACCESS_TOKEN}" };`
  }));

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;

    if (request.headers().authorization !== `Bearer ${ACCESS_TOKEN}`) {
      return json(route, { error: "UNAUTHORIZED" }, 401);
    }

    if (method === "GET" && path === "/api/v1/integrations/a2a/mandate-keys/active") {
      return json(route, activeKeyId
        ? {
            configured: true, tenantId: "tenant-browser-e2e", ownerId: "owner-browser-e2e",
            keyId: activeKeyId, algorithm: "ECDSA-P256-SHA256", createdAt: new Date().toISOString()
          }
        : { configured: false, tenantId: "tenant-browser-e2e", ownerId: "owner-browser-e2e" });
    }
    if (method === "GET" && path === "/api/v1/integrations/a2a/tasks") {
      return json(route, { tasks: [] });
    }
    if (method === "GET" && path === "/api/v1/integrations/a2a") {
      return json(route, { agents: [] });
    }
    if (method === "GET" && path.startsWith("/api/v1/notifications")) {
      return json(route, { notifications: [], unreadCount: 0 });
    }
    if (method === "POST" && path === "/api/v1/integrations/a2a/mandate-keys/challenge") {
      return json(route, {
        challengeId: "11111111-1111-4111-8111-111111111111",
        message: challengeMessage,
        expiresAt: new Date(Date.now() + 4 * 60_000).toISOString()
      });
    }
    if (method === "POST" && path === "/api/v1/integrations/a2a/mandate-keys/register") {
      const body = request.postDataJSON();
      observedWrites.push({ path, body });
      if (!body.publicKeyJwk || Object.keys(body.publicKeyJwk).sort().join(",") !== "crv,kty,x,y" ||
          !verifyBrowserSignature(body.publicKeyJwk, challengeMessage, body.proofSignature)) {
        return json(route, { error: "INVALID_BROWSER_PROOF" }, 400);
      }
      const keyId = keyIdFor(body.publicKeyJwk);
      publicKeys.set(keyId, body.publicKeyJwk);
      activeKeyId = keyId;
      return json(route, { keyId, configured: true }, 201);
    }
    if (method === "POST" && path === "/api/v1/integrations/a2a/mandate-keys/rotate/challenge") {
      const body = request.postDataJSON();
      const proposedKeyId = keyIdFor(body.publicKeyJwk);
      rotationChallenge = {
        challengeId: "22222222-2222-4222-8222-222222222222",
        currentKeyId: activeKeyId,
        proposedKeyId,
        proposedPublicKeyJwk: body.publicKeyJwk,
        message: [
          "TOMAN-A2A-OWNER-KEY-ROTATION-V1",
          `tenant=tenant-browser-e2e`,
          `owner=owner-browser-e2e`,
          `current=${activeKeyId}`,
          `proposed=${proposedKeyId}`,
          "nonce=one-time-rotation-challenge"
        ].join("\n"),
        expiresAt: new Date(Date.now() + 4 * 60_000).toISOString()
      };
      return json(route, rotationChallenge);
    }
    if (method === "POST" && path === "/api/v1/integrations/a2a/mandate-keys/rotate") {
      const body = request.postDataJSON();
      observedWrites.push({ path, body });
      const currentPublicKey = publicKeys.get(rotationChallenge?.currentKeyId);
      const proposedPublicKey = rotationChallenge?.proposedPublicKeyJwk;
      const valid =
        rotationChallenge &&
        body.challengeId === rotationChallenge.challengeId &&
        currentPublicKey && proposedPublicKey &&
        verifyBrowserSignature(currentPublicKey, rotationChallenge.message, body.currentKeySignature) &&
        verifyBrowserSignature(proposedPublicKey, rotationChallenge.message, body.proposedKeySignature);
      if (!valid) return json(route, { error: "INVALID_ROTATION_PROOF" }, 400);
      publicKeys.set(rotationChallenge.proposedKeyId, proposedPublicKey);
      const previousKeyId = activeKeyId;
      activeKeyId = rotationChallenge.proposedKeyId;
      return json(route, { keyId: activeKeyId, previousKeyId });
    }

    return json(route, { error: `UNMOCKED_E2E_ROUTE:${method}:${path}` }, 404);
  });

  page.on("dialog", async (dialog) => {
    allConfirmedDialogs.push(dialog.message());
    await dialog.accept();
  });

  await page.goto("/");
  await page.getByRole("button", { name: /ایجنت‌های همکار/ }).click();

  const setupButton = page.getByRole("button", { name: "راه‌اندازی کلید امضای مالک" });
  await expect(setupButton).toBeVisible();
  await setupButton.click();

  const rotateButton = page.getByRole("button", { name: "چرخش کلید امضای مالک" });
  await expect(rotateButton).toBeVisible();
  await expect(rotateButton).toBeEnabled();
  expect(allConfirmedDialogs.some((message) => message.includes(challengeMessage))).toBe(true);

  const enrolledKeyId = activeKeyId;
  expect(enrolledKeyId).toMatch(/^[0-9a-f]{64}$/);
  const enrolledKeyState = await page.evaluate(async (keyId) => {
    const db = await new Promise((resolve, reject) => {
      const opening = indexedDB.open("toman-agent-private-keys", 1);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction("owner-signing-keys", "readonly");
        const reading = transaction.objectStore("owner-signing-keys").get(keyId);
        reading.onsuccess = () => {
          const key = reading.result;
          resolve(key ? {
            type: key.type,
            extractable: key.extractable,
            algorithm: key.algorithm.name,
            namedCurve: key.algorithm.namedCurve,
            usages: key.usages
          } : null);
        };
        reading.onerror = () => reject(reading.error);
      });
    } finally {
      db.close();
    }
  }, enrolledKeyId);
  expect(enrolledKeyState).toEqual({
    type: "private",
    extractable: false,
    algorithm: "ECDSA",
    namedCurve: "P-256",
    usages: ["sign"]
  });

  // Rotation after reload proves that IndexedDB can structured-clone and restore
  // the non-extractable CryptoKey, rather than merely retaining an in-memory object.
  await page.reload();
  await page.getByRole("button", { name: /ایجنت‌های همکار/ }).click();
  const reloadedRotateButton = page.getByRole("button", { name: "چرخش کلید امضای مالک" });
  await expect(reloadedRotateButton).toBeEnabled();
  await reloadedRotateButton.click();

  await expect(page.getByText(/کلید امضای مالک با موفقیت چرخانده شد/)).toBeVisible();
  expect(rotationChallenge).not.toBeNull();
  expect(activeKeyId).toBe(rotationChallenge.proposedKeyId);
  expect(allConfirmedDialogs.some((message) => message.includes(rotationChallenge.message))).toBe(true);

  const writeBodies = observedWrites.map((item) => item.body);
  for (const body of writeBodies) {
    expect(JSON.stringify(body)).not.toMatch(/"d"\s*:/);
    expect(JSON.stringify(body)).not.toMatch(/privateKey|private_key|pkcs8/i);
  }
  expect(observedWrites.map((item) => item.path)).toEqual([
    "/api/v1/integrations/a2a/mandate-keys/register",
    "/api/v1/integrations/a2a/mandate-keys/rotate"
  ]);

  await page.reload();
  await page.getByRole("button", { name: /ایجنت‌های همکار/ }).click();
  await expect(page.getByRole("button", { name: "چرخش کلید امضای مالک" })).toBeEnabled();
  const storedKeyIds = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const opening = indexedDB.open("toman-agent-private-keys", 1);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction("owner-signing-keys", "readonly");
        const reading = transaction.objectStore("owner-signing-keys").getAllKeys();
        reading.onsuccess = () => resolve(reading.result);
        reading.onerror = () => reject(reading.error);
      });
    } finally {
      db.close();
    }
  });
  expect(storedKeyIds).toContain(enrolledKeyId);
  expect(storedKeyIds).toContain(activeKeyId);
  expect(storedKeyIds).toHaveLength(2);
});
