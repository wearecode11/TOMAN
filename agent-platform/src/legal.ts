import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { LegalSourceRecord, Principal } from "./types.ts";
import type { AgentStore } from "./store.ts";

const sourceInputSchema = z.object({
  jurisdiction: z.string().min(2).max(64),
  issuingAuthority: z.string().min(2).max(200),
  title: z.string().min(3).max(500),
  documentType: z.enum(["statute","regulation","circular","official_guidance","court_material","secondary"]),
  officialIdentifier: z.string().max(200).optional(),
  sourceUrl: z.string().url(),
  publicationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  effectiveTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  status: z.enum(["active","superseded","repealed","unverified"]).default("unverified"),
  language: z.string().min(2).max(16).default("fa"),
  content: z.string().min(20).max(1_000_000)
}).refine((value) => {
  try { return new URL(value.sourceUrl).protocol === "https:"; } catch { return false; }
}, "Source URL must use HTTPS")
.refine((value) => !value.effectiveFrom || !value.effectiveTo || value.effectiveFrom <= value.effectiveTo,
  "effectiveTo must not be before effectiveFrom");

export type LegalSourceInput = z.input<typeof sourceInputSchema>;
const LEGAL_CORPUS_OWNER = "__tenant_legal_corpus__";

export interface LegalSourceSearchResult {
  sourceId: string;
  title: string;
  issuingAuthority: string;
  jurisdiction: string;
  documentType: LegalSourceRecord["documentType"];
  officialIdentifier?: string;
  sourceUrl: string;
  publicationDate: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  status: LegalSourceRecord["status"];
  sourceSha256: string;
  excerpt: string;
}

export class LegalKnowledgeService {
  constructor(private readonly store: AgentStore) {}

  async ingest(actor: Principal, input: unknown): Promise<LegalSourceRecord> {
    const value = sourceInputSchema.parse(input);
    if (value.status === "active" && (
      !actor.scopes.includes("legal:sources:verify") ||
      !actor.roles.includes("legal_source_verifier")
    )) {
      throw new Error("LEGAL_SOURCE_VERIFICATION_SCOPE_REQUIRED");
    }
    const record: LegalSourceRecord = {
      jurisdiction: value.jurisdiction,
      issuingAuthority: value.issuingAuthority,
      title: value.title,
      documentType: value.documentType,
      sourceUrl: value.sourceUrl,
      publicationDate: value.publicationDate,
      status: value.status,
      language: value.language,
      content: value.content,
      ...(value.officialIdentifier ? { officialIdentifier: value.officialIdentifier } : {}),
      ...(value.effectiveFrom ? { effectiveFrom: value.effectiveFrom } : {}),
      ...(value.effectiveTo ? { effectiveTo: value.effectiveTo } : {}),
      id: randomUUID(),
      tenantId: actor.tenantId,
      sourceSha256: createHash("sha256").update(value.content, "utf8").digest("hex"),
      retrievedAt: new Date().toISOString(),
      verifiedBy: value.status === "active" ? actor.subject : "unverified"
    };
    await this.store.put(actor.tenantId, LEGAL_CORPUS_OWNER, "legal-source", record.id, record);
    return record;
  }

  async search(actor: Principal, query: string, jurisdiction = "IR", asOf = new Date().toISOString().slice(0, 10), limit = 8): Promise<LegalSourceSearchResult[]> {
    const normalized = query.trim().toLocaleLowerCase();
    if (normalized.length < 2) throw new Error("QUERY_TOO_SHORT");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error("INVALID_AS_OF_DATE");
    const records = await this.store.list<LegalSourceRecord>(actor.tenantId, LEGAL_CORPUS_OWNER, "legal-source");
    return records
      .filter((record) => record.jurisdiction.toLowerCase() === jurisdiction.toLowerCase())
      .filter((record) => record.publicationDate <= asOf)
      .filter((record) => !record.effectiveFrom || record.effectiveFrom <= asOf)
      .filter((record) => !record.effectiveTo || record.effectiveTo >= asOf)
      .filter((record) => record.status === "active")
      .map((record) => {
        const haystack = (record.title + "\n" + record.officialIdentifier + "\n" + record.content).toLocaleLowerCase();
        const score = normalized.split(/\s+/).filter((term) => haystack.includes(term)).length;
        return { record, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || b.record.publicationDate.localeCompare(a.record.publicationDate))
      .slice(0, Math.min(Math.max(limit, 1), 20))
      .map(({ record }) => {
        const index = record.content.toLocaleLowerCase().indexOf(normalized);
        const excerptStart = Math.max(0, (index >= 0 ? index : 0) - 180);
        const excerpt = record.content.slice(excerptStart, excerptStart + 650);
        return {
          sourceId: record.id,
          title: record.title,
          issuingAuthority: record.issuingAuthority,
          jurisdiction: record.jurisdiction,
          documentType: record.documentType,
          ...(record.officialIdentifier ? { officialIdentifier: record.officialIdentifier } : {}),
          sourceUrl: record.sourceUrl,
          publicationDate: record.publicationDate,
          ...(record.effectiveFrom ? { effectiveFrom: record.effectiveFrom } : {}),
          ...(record.effectiveTo ? { effectiveTo: record.effectiveTo } : {}),
          status: record.status,
          sourceSha256: record.sourceSha256,
          excerpt
        };
      });
  }
}
