import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, chmod } from "node:fs/promises";
import path from "node:path";

/** Durable one-time nonce reservations. Use a shared transactional database for multi-region deployments. */
export class FileNonceReservations {
  private readonly root: string;
  constructor(root: string) { this.root = path.resolve(root); }

  async initialize(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700);
  }

  async reserve(scope: string, nonce: bigint): Promise<void> {
    if (nonce < 0n) throw new Error("INVALID_NONCE");
    const digest = createHash("sha256").update(scope + ":" + nonce.toString()).digest("hex");
    const filename = path.join(this.root, digest + ".nonce");
    const handle = await open(filename, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error("NONCE_ALREADY_USED");
      throw error;
    });
    try {
      await handle.writeFile(randomUUID(), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
