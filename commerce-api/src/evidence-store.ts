import { createCipheriv, createDecipheriv, randomBytes, createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, chmod } from "node:fs/promises";
import path from "node:path";

export interface EvidenceMetadata {
  id: string;
  tradeId: string;
  escrow: string;
  milestoneId: string;
  uploader: string;
  contentType: string;
  evidenceHash: string;
  ciphertextHash: string;
  createdAt: number;
  sizeBytes: number;
}
interface StoredEvidence extends EvidenceMetadata {
  iv: string;
  authTag: string;
  ciphertext: string;
}

export class EncryptedEvidenceStore {
  readonly root: string;
  private readonly key: Buffer;

  constructor(root: string, keyHex: string) {
    if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) {
      throw new Error("COMMERCE_EVIDENCE_KEY must be exactly 32 bytes encoded as 64 hex characters");
    }
    this.root = path.resolve(root);
    this.key = Buffer.from(keyHex, "hex");
  }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700);
  }

  async put(input: {
    tradeId: string; escrow: string; milestoneId: string; uploader: string;
    contentType: string; evidenceHash: string; plaintext: Uint8Array;
  }): Promise<EvidenceMetadata> {
    if (input.plaintext.byteLength === 0 || input.plaintext.byteLength > 10 * 1024 * 1024) {
      throw new Error("EVIDENCE_SIZE_OUT_OF_RANGE");
    }
    const id = randomUUID();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(input.plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const ciphertextHash = createHash("sha256").update(ciphertext).digest("hex");
    const metadata: EvidenceMetadata = {
      id, tradeId: input.tradeId, escrow: input.escrow, milestoneId: input.milestoneId,
      uploader: input.uploader, contentType: input.contentType, evidenceHash: input.evidenceHash,
      ciphertextHash: "0x" + ciphertextHash, createdAt: Math.floor(Date.now() / 1000),
      sizeBytes: input.plaintext.byteLength
    };
    const stored: StoredEvidence = {
      ...metadata, iv: iv.toString("hex"), authTag: authTag.toString("hex"),
      ciphertext: ciphertext.toString("base64")
    };
    const target = this.filePath(id);
    const temporary = target + "." + randomUUID() + ".tmp";
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(stored), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
    return metadata;
  }

  async getMetadata(id: string): Promise<EvidenceMetadata> {
    const raw = await readFile(this.filePath(id), "utf8");
    const stored = JSON.parse(raw) as StoredEvidence;
    const { iv: _iv, authTag: _tag, ciphertext: _ciphertext, ...metadata } = stored;
    return metadata;
  }

  async get(id: string): Promise<{ metadata: EvidenceMetadata; plaintext: Uint8Array }> {
    const raw = await readFile(this.filePath(id), "utf8");
    const stored = JSON.parse(raw) as StoredEvidence;
    const ciphertext = Buffer.from(stored.ciphertext, "base64");
    const actualHash = createHash("sha256").update(ciphertext).digest("hex");
    if (actualHash !== stored.ciphertextHash.slice(2)) throw new Error("EVIDENCE_CIPHERTEXT_INTEGRITY_FAILURE");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(stored.iv, "hex"));
    decipher.setAuthTag(Buffer.from(stored.authTag, "hex"));
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const { iv: _iv, authTag: _tag, ciphertext: _ciphertext, ...metadata } = stored;
    return { metadata, plaintext };
  }

  private filePath(id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("INVALID_EVIDENCE_ID");
    return path.join(this.root, id + ".json");
  }
}
