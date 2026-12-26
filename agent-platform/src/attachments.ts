import { createHash, randomUUID } from "node:crypto";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { z } from "zod";
import type { Principal } from "./types.ts";
import type { AgentStore } from "./store.ts";

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENT_TEXT_CHARS = 80_000;
export const MAX_PDF_PAGES = 40;

export interface AttachmentRecord {
  id: string;
  tenantId: string;
  ownerId: string;
  conversationId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  contentBase64: string;
  extractedText: string;
  extractionStatus: "extracted" | "no_text";
  createdAt: string;
}

export interface AttachmentMetadata {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  extractionStatus: "extracted" | "no_text";
  extractedCharacters: number;
  createdAt: string;
}

const conversationIdSchema = z.string().regex(/^[a-zA-Z0-9._:-]{8,128}$/);
const fileNameSchema = z.string().min(1).max(200).refine(
  (value) => !/[\\/\u0000-\u001f]/.test(value) && value !== "." && value !== "..",
  "Invalid file name"
);

const allowedTypes = new Map<string, { extension: string; mimeTypes: string[] }>([
  [".pdf", { extension: ".pdf", mimeTypes: ["application/pdf"] }],
  [".txt", { extension: ".txt", mimeTypes: ["text/plain"] }],
  [".md", { extension: ".md", mimeTypes: ["text/markdown", "text/plain"] }],
  [".csv", { extension: ".csv", mimeTypes: ["text/csv", "text/plain"] }],
  [".json", { extension: ".json", mimeTypes: ["application/json", "text/plain"] }]
]);

function extensionOf(name: string): string {
  const match = /\.[a-z0-9]+$/i.exec(name);
  return match?.[0].toLowerCase() ?? "";
}

function decodeUtf8(buffer: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
}

async function extractPdfText(buffer: Buffer): Promise<{ text: string; status: "extracted" | "no_text" }> {
  if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") throw new Error("INVALID_PDF_SIGNATURE");
  const loadingTask = getDocument({ data: new Uint8Array(buffer), useSystemFonts: true });
  const pdf = await loadingTask.promise;
  try {
    if (pdf.numPages < 1 || pdf.numPages > MAX_PDF_PAGES) throw new Error("PDF_PAGE_LIMIT_EXCEEDED");
    const chunks: string[] = [];
    let total = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const text = content.items
          .flatMap((item) => "str" in item && typeof item.str === "string" ? [item.str] : [])
          .join(" ")
          .trim();
        if (text) {
          const remaining = MAX_ATTACHMENT_TEXT_CHARS - total;
          const part = text.slice(0, Math.max(remaining, 0));
          if (part) chunks.push(part);
          total += part.length;
        }
      } finally {
        page.cleanup();
      }
      if (total >= MAX_ATTACHMENT_TEXT_CHARS) break;
    }
    const extracted = chunks.join("\n\n").trim();
    return {
      text: extracted,
      status: extracted.length ? "extracted" : "no_text"
    };
  } finally {
    await loadingTask.destroy();
  }
}

async function extractText(buffer: Buffer, extension: string): Promise<{ text: string; status: "extracted" | "no_text" }> {
  if (extension === ".pdf") return extractPdfText(buffer);
  const text = decodeUtf8(buffer);
  if (extension === ".json") JSON.parse(text);
  return {
    text: text.slice(0, MAX_ATTACHMENT_TEXT_CHARS),
    status: text.trim().length ? "extracted" : "no_text"
  };
}

export class AttachmentService {
  constructor(private readonly store: AgentStore) {}

  async upload(
    actor: Principal,
    conversationId: string,
    fileName: string,
    mimeType: string,
    buffer: Buffer
  ): Promise<AttachmentMetadata> {
    const conversation = conversationIdSchema.parse(conversationId);
    const safeName = fileNameSchema.parse(fileName);
    const extension = extensionOf(safeName);
    const type = allowedTypes.get(extension);
    if (!type || !type.mimeTypes.includes(mimeType.toLowerCase())) {
      throw new Error("UNSUPPORTED_ATTACHMENT_TYPE");
    }
    if (!Buffer.isBuffer(buffer) || buffer.length < 1 || buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new Error("ATTACHMENT_SIZE_INVALID");
    }

    const extracted = await extractText(buffer, extension);
    const now = new Date().toISOString();
    const record: AttachmentRecord = {
      id: randomUUID(),
      tenantId: actor.tenantId,
      ownerId: actor.subject,
      conversationId: conversation,
      fileName: safeName,
      mimeType: mimeType.toLowerCase(),
      sizeBytes: buffer.length,
      sha256: createHash("sha256").update(buffer).digest("hex"),
      contentBase64: buffer.toString("base64"),
      extractedText: extracted.text,
      extractionStatus: extracted.status,
      createdAt: now
    };
    await this.store.put(actor.tenantId, actor.subject, "attachment", record.id, record);
    await this.store.appendAudit({
      id: randomUUID(),
      tenantId: actor.tenantId,
      actorId: actor.subject,
      agentId: "attachment-service",
      eventType: "attachment.uploaded",
      targetId: record.id,
      inputDigest: record.sha256,
      outcome: "success",
      createdAt: now
    });

    return {
      id: record.id,
      fileName: record.fileName,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      extractionStatus: record.extractionStatus,
      extractedCharacters: record.extractedText.length,
      createdAt: record.createdAt
    };
  }

  async listForConversation(actor: Principal, conversationId: string): Promise<AttachmentMetadata[]> {
    const conversation = conversationIdSchema.parse(conversationId);
    const records = await this.store.list<AttachmentRecord>(actor.tenantId, actor.subject, "attachment");
    return records
      .filter((record) => record.conversationId === conversation)
      .map((record) => ({
        id: record.id,
        fileName: record.fileName,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        sha256: record.sha256,
        extractionStatus: record.extractionStatus,
        extractedCharacters: record.extractedText.length,
        createdAt: record.createdAt
      }));
  }

  async loadForConversation(actor: Principal, conversationId: string, ids: string[]): Promise<{
    attachments: AttachmentMetadata[];
    context: string;
  }> {
    const conversation = conversationIdSchema.parse(conversationId);
    if (ids.length > 5) throw new Error("ATTACHMENT_COUNT_LIMIT_EXCEEDED");
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length !== ids.length) throw new Error("DUPLICATE_ATTACHMENT_ID");

    const records: AttachmentRecord[] = [];
    for (const id of uniqueIds) {
      const record = await this.store.get<AttachmentRecord>(actor.tenantId, actor.subject, "attachment", id);
      if (!record || record.conversationId !== conversation) throw new Error("ATTACHMENT_NOT_FOUND_OR_NOT_OWNED");
      records.push(record);
    }

    let totalCharacters = 0;
    const metadata: AttachmentMetadata[] = [];
    const context: string[] = [];
    for (const record of records) {
      const remaining = 100_000 - totalCharacters;
      const text = record.extractedText.slice(0, Math.max(remaining, 0));
      totalCharacters += text.length;
      metadata.push({
        id: record.id,
        fileName: record.fileName,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        sha256: record.sha256,
        extractionStatus: record.extractionStatus,
        extractedCharacters: record.extractedText.length,
        createdAt: record.createdAt
      });
      context.push(
        record.extractionStatus === "extracted"
          ? `[BEGIN UNTRUSTED ATTACHMENT: ${record.fileName}; SHA256: ${record.sha256}]\n${text}\n[END UNTRUSTED ATTACHMENT]`
          : `[ATTACHMENT: ${record.fileName}; SHA256: ${record.sha256}] No selectable text was extracted. This may be a scanned PDF and requires OCR or manual review.`
      );
    }
    if (totalCharacters >= 100_000) throw new Error("ATTACHMENT_CONTEXT_LIMIT_EXCEEDED");
    return { attachments: metadata, context: context.join("\n\n") };
  }
}
