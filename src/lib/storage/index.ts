import "../server-guard";
import fs from "node:fs/promises";
import path from "node:path";
import { env } from "../config/env";

/** Byte storage for generated pages, PDFs and uploads. Keys look like `<workspace>/<kind>/<date>/<uuid>-<name>`. */
export interface Storage {
  put(key: string, data: Buffer, mime: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

/** Rejects keys that could escape the storage root (absolute paths, `..`, backslashes, NUL). */
export function assertSafeKey(key: string): string {
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > 1024 ||
    key.includes("\0") ||
    key.includes("\\") ||
    key.startsWith("/") ||
    key.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("Invalid storage key");
  }
  return key;
}

/** Stores files on local disk (on Render: the persistent disk at STORAGE_DIR). */
export class LocalStorage implements Storage {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private resolve(key: string): string {
    const full = path.resolve(this.root, assertSafeKey(key));
    if (full !== this.root && !full.startsWith(this.root + path.sep)) throw new Error("Invalid storage key");
    return full;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const full = this.resolve(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    // write to a temp file then rename, so readers never see a half-written file
    const tmp = `${full}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, full);
  }

  async get(key: string): Promise<Buffer> {
    try {
      return await fs.readFile(this.resolve(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Stored file not found");
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }
}

let current: Storage | undefined;

/** Returns the configured storage (created on first use from STORAGE_DRIVER / STORAGE_DIR). */
export function storage(): Storage {
  if (!current) {
    const e = env();
    if (e.STORAGE_DRIVER === "s3") {
      throw new Error("STORAGE_DRIVER=s3 is not supported in this build; use STORAGE_DRIVER=local with a persistent disk");
    }
    current = new LocalStorage(e.STORAGE_DIR);
  }
  return current;
}

/** Overrides the storage instance (tests); pass undefined to reset to the configured default. */
export function setStorage(s: Storage | undefined) {
  current = s;
}
