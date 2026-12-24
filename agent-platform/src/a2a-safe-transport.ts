import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

const MAX_REQUEST_BYTES = 1_048_576;
const MAX_RESPONSE_BYTES = 4_194_304;

export interface ResolvedPublicAddress {
  address: string;
  family: 4 | 6;
}

function ipv4Number(address: string): number {
  const parts = address.split(".");
  if (parts.length !== 4) throw new Error("REMOTE_A2A_DNS_ADDRESS_INVALID");
  return parts.reduce((value, part) => {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) {
      throw new Error("REMOTE_A2A_DNS_ADDRESS_INVALID");
    }
    return ((value << 8) | Number(part)) >>> 0;
  }, 0);
}

function inV4(address: number, network: string, prefix: number): boolean {
  const base = ipv4Number(network);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (address & mask) === (base & mask);
}

function ipv6Words(address: string): number[] {
  const normalized = address.toLowerCase().split("%")[0]!;
  if (normalized.includes(".")) throw new Error("REMOTE_A2A_DNS_ADDRESS_INVALID");
  const halves = normalized.split("::");
  if (halves.length > 2) throw new Error("REMOTE_A2A_DNS_ADDRESS_INVALID");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    throw new Error("REMOTE_A2A_DNS_ADDRESS_INVALID");
  }
  const words = [...left, ...Array(missing).fill("0"), ...right].map((part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) throw new Error("REMOTE_A2A_DNS_ADDRESS_INVALID");
    return Number.parseInt(part, 16);
  });
  if (words.length !== 8) throw new Error("REMOTE_A2A_DNS_ADDRESS_INVALID");
  return words;
}

function inV6(words: number[], prefix: number[]): boolean {
  for (let i = 0; i < prefix.length; i += 1) {
    if (words[i] !== prefix[i]) return false;
  }
  return true;
}

export function isPublicRemoteAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    const blocked: Array<[string, number]> = [
      ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
      ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
      ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
      ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
      ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
    ];
    return !blocked.some(([network, prefix]) => inV4(value, network, prefix));
  }
  if (family !== 6 || address.includes(".")) return false;
  const words = ipv6Words(address);
  // Permit only global-unicast 2000::/3. Exclude documentation, protocol
  // assignments, 6to4, and the newer documentation allocation.
  if ((words[0]! & 0xe000) !== 0x2000) return false;
  // 2001::/23 is the IETF protocol-assignment block; conservatively reject
  // the entire block rather than trying to maintain its many special cases.
  if ((words[0] === 0x2001 && words[1]! <= 0x01ff) ||
      inV6(words, [0x2001, 0x0db8]) ||
      inV6(words, [0x2002]) ||
      inV6(words, [0x3fff])) return false;
  return true;
}

type DNSResolver = (hostname: string, options: { all: true; verbatim: true }) =>
  Promise<Array<{ address: string; family: number }>>;

export async function resolvePinnedPublicAddress(
  hostname: string,
  resolver: DNSResolver = dnsLookup as DNSResolver,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<ResolvedPublicAddress> {
  if (isIP(hostname)) throw new Error("REMOTE_A2A_IP_LITERAL_BLOCKED");
  const records = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
    const signal = options.signal;
    let settled = false;
    const finish = (error?: unknown, value?: Array<{ address: string; family: number }>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value ?? []);
    };
    const abort = () => finish(signal?.reason ?? new Error("REMOTE_A2A_REQUEST_ABORTED"));
    const timer = setTimeout(() => finish(new Error("REMOTE_A2A_DNS_TIMEOUT")), options.timeoutMs ?? 30_000);
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    resolver(hostname, { all: true, verbatim: true }).then(
      (value) => finish(undefined, value),
      (error) => finish(error)
    );
  });
  if (!records.length) throw new Error("REMOTE_A2A_DNS_EMPTY");
  // Fail closed if even one answer is non-public; do not let address ordering
  // or a mixed public/private answer set become a bypass.
  if (records.some((record) => !isPublicRemoteAddress(record.address))) {
    throw new Error("REMOTE_A2A_DNS_NON_PUBLIC_ADDRESS_BLOCKED");
  }
  const selected = records[0]!;
  return { address: selected.address, family: selected.family as 4 | 6 };
}

function readResponse(response: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (size > MAX_RESPONSE_BYTES) {
        response.destroy(new Error("REMOTE_A2A_RESPONSE_TOO_LARGE"));
        return;
      }
      chunks.push(data);
    });
    response.on("end", () => resolve(Buffer.concat(chunks)));
    response.on("error", reject);
  });
}

export async function safeRemoteA2AFetch(
  input: RequestInfo | URL,
  init: RequestInit,
  token: string,
  timeoutMs = 30_000
): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.username || url.password || url.hash ||
      url.port && url.port !== "443") {
    throw new Error("REMOTE_A2A_ENDPOINT_INVALID");
  }
  if (init.redirect && init.redirect !== "error") {
    throw new Error("REMOTE_A2A_REDIRECT_BLOCKED");
  }
  const signal = init.signal ?? request.signal;
  if (signal.aborted) throw signal.reason ?? new Error("REMOTE_A2A_REQUEST_ABORTED");
  const deadline = Date.now() + timeoutMs;
  const body = request.method === "GET" || request.method === "HEAD"
    ? undefined
    : Buffer.from(await request.arrayBuffer());
  if (body && body.length > MAX_REQUEST_BYTES) throw new Error("REMOTE_A2A_REQUEST_TOO_LARGE");

  const dnsBudgetMs = deadline - Date.now();
  if (dnsBudgetMs <= 0) throw new Error("REMOTE_A2A_REQUEST_TIMEOUT");
  const pinned = await resolvePinnedPublicAddress(url.hostname, dnsLookup as DNSResolver, {
    signal, timeoutMs: dnsBudgetMs
  });
  const remainingBudgetMs = deadline - Date.now();
  if (remainingBudgetMs <= 0) throw new Error("REMOTE_A2A_REQUEST_TIMEOUT");
  const headers = new Headers(request.headers);
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  headers.set("authorization", `Bearer ${token}`);
  headers.set("accept-encoding", "identity");
  headers.delete("host");
  const headerRecord: Record<string, string> = {};
  headers.forEach((value, key) => { headerRecord[key] = value; });

  const options: RequestOptions = {
    protocol: "https:",
    hostname: url.hostname,
    port: 443,
    path: url.pathname + url.search,
    method: request.method,
    headers: headerRecord,
    agent: false,
    servername: url.hostname,
    rejectUnauthorized: true,
    lookup: ((_hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void) => {
      callback(null, pinned.address, pinned.family);
    }) as RequestOptions["lookup"]
  };

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const timer = setTimeout(() => {
      outgoing.destroy(new Error("REMOTE_A2A_REQUEST_TIMEOUT"));
    }, remainingBudgetMs);
    const abort = () => outgoing.destroy(new Error("REMOTE_A2A_REQUEST_ABORTED"));
    const outgoing = httpsRequest(options, async (incoming) => {
      try {
        if (incoming.statusCode && incoming.statusCode >= 300 && incoming.statusCode < 400) {
          incoming.destroy();
          throw new Error("REMOTE_A2A_REDIRECT_BLOCKED");
        }
        const contentEncoding = String(incoming.headers["content-encoding"] ?? "identity").toLowerCase().trim();
        if (contentEncoding && contentEncoding !== "identity") {
          incoming.destroy();
          throw new Error("REMOTE_A2A_CONTENT_ENCODING_UNSUPPORTED");
        }
        const declaredLength = Number(incoming.headers["content-length"] ?? 0);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
          incoming.destroy();
          throw new Error("REMOTE_A2A_RESPONSE_TOO_LARGE");
        }
        const responseBody = await readResponse(incoming);
        if (settled) return;
        settled = true;
        const status = incoming.statusCode ?? 502;
        resolve(new Response([204, 205, 304].includes(status) ? null : new Uint8Array(responseBody), {
          status,
          ...(incoming.statusMessage ? { statusText: incoming.statusMessage } : {}),
          headers: incoming.headers as HeadersInit
        }));
      } catch (error) {
        finishReject(error);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      }
    });
    outgoing.on("error", (error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      finishReject(error.message === "REMOTE_A2A_REQUEST_TIMEOUT"
        ? error
        : new Error("REMOTE_A2A_TRANSPORT_ERROR", { cause: error }));
    });
    signal.addEventListener("abort", abort, { once: true });
    if (body) outgoing.write(body);
    outgoing.end();
  });
}
