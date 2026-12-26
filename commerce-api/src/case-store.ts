import { mkdir, open, readFile, chmod } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export interface ArbitrationCaseRecord {
  caseId: string;
  tradeId: string;
  escrow: string;
  openedBy: string;
  evidenceHash: string;
  evidenceIds: readonly string[];
  evidenceIdsHash: string;
  registrationSignature: string;
  createdAt: number;
}
export interface ArbitrationDecisionRecord {
  caseId: string;
  tradeId: string;
  arbitrator: string;
  sellerAward: string;
  buyerRefund: string;
  decisionHash: string;
  deadline: string;
  nonce: string;
  signature: string;
  createdAt: number;
}

export class ArbitrationCaseStore {
  private readonly root: string;
  constructor(root: string) { this.root = path.resolve(root); }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700);
  }

  async createCase(input: Omit<ArbitrationCaseRecord, "caseId" | "createdAt">): Promise<ArbitrationCaseRecord> {
    const record: ArbitrationCaseRecord = {
      ...input, caseId: randomUUID(), createdAt: Math.floor(Date.now()/1000)
    };
    await this.writeNew(this.casePath(record.caseId), record);
    return record;
  }

  async getCase(caseId: string): Promise<ArbitrationCaseRecord> {
    return JSON.parse(await readFile(this.casePath(caseId), "utf8")) as ArbitrationCaseRecord;
  }

  async saveDecision(input: Omit<ArbitrationDecisionRecord, "createdAt">): Promise<ArbitrationDecisionRecord> {
    const record: ArbitrationDecisionRecord = { ...input, createdAt: Math.floor(Date.now()/1000) };
    await this.writeNew(this.decisionPath(record.caseId), record);
    return record;
  }

  async getDecision(caseId: string): Promise<ArbitrationDecisionRecord> {
    return JSON.parse(await readFile(this.decisionPath(caseId), "utf8")) as ArbitrationDecisionRecord;
  }

  private async writeNew(filename: string, value: unknown): Promise<void> {
    const handle = await open(filename, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error("CASE_RECORD_ALREADY_EXISTS");
      throw error;
    });
    try {
      await handle.writeFile(JSON.stringify(value), "utf8");
      await handle.sync();
    } finally { await handle.close(); }
  }

  private casePath(caseId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(caseId)) throw new Error("INVALID_CASE_ID");
    return path.join(this.root, caseId + ".case.json");
  }
  private decisionPath(caseId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(caseId)) throw new Error("INVALID_CASE_ID");
    return path.join(this.root, caseId + ".decision.json");
  }
}
