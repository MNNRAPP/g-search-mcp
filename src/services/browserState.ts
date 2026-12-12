import { BrowserContextOptions } from "playwright";
import { logger } from "../utils/logger.js";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

export type StorageState = Exclude<
  BrowserContextOptions["storageState"],
  string | undefined
>;

export interface TrustedState<T> {
  storageState: StorageState;
  savedState: T;
}

const STATE_FORMAT_VERSION = 1;
const KEY_FILE_NAME = "state.key";
const KEY_LENGTH = 32;

let cachedKey: Buffer | null = null;

function isOwnedByCurrentUser(stats: fs.Stats): boolean {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    return true;
  }
  return stats.uid === process.getuid();
}

function isPrivateToCurrentUser(stats: fs.Stats): boolean {
  if (process.platform === "win32") {
    return true;
  }
  return isOwnedByCurrentUser(stats) && (stats.mode & 0o077) === 0;
}

/**
 * Directory holding saved browser state. It is created by this tool, owned by
 * the current user and not accessible to anyone else; anything else is refused.
 */
export function getStateDir(): string {
  const dir = path.join(os.homedir(), ".g-search-mcp");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stats = fs.lstatSync(dir);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`Browser state directory ${dir} is not a regular directory`);
  }
  if (!isOwnedByCurrentUser(stats)) {
    throw new Error(`Browser state directory ${dir} is not owned by the current user`);
  }
  if (!isPrivateToCurrentUser(stats)) {
    fs.chmodSync(dir, 0o700);
  }
  return dir;
}

export function defaultStateFile(name: string): string {
  return path.join(getStateDir(), name);
}

function readKeyFile(keyFile: string): Buffer {
  const fd = fs.openSync(keyFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || !isPrivateToCurrentUser(stats)) {
      throw new Error(`Browser state key ${keyFile} is not private to the current user`);
    }
    const key = fs.readFileSync(fd);
    if (key.length !== KEY_LENGTH) {
      throw new Error(`Browser state key ${keyFile} has an unexpected length`);
    }
    return key;
  } finally {
    fs.closeSync(fd);
  }
}

function getSigningKey(): Buffer {
  if (cachedKey) {
    return cachedKey;
  }
  const keyFile = path.join(getStateDir(), KEY_FILE_NAME);
  try {
    const key = crypto.randomBytes(KEY_LENGTH);
    fs.writeFileSync(keyFile, key, { flag: "wx", mode: 0o600 });
  } catch (e: any) {
    if (e?.code !== "EEXIST") {
      throw e;
    }
  }
  cachedKey = readKeyFile(keyFile);
  return cachedKey;
}

function sign(payload: string, key: Buffer): string {
  return crypto.createHmac("sha256", key).update(payload, "utf8").digest("hex");
}

/**
 * Load browser state that this tool wrote. The file is read exactly once and the
 * parsed object is returned, so callers must hand that object (never the path)
 * to Playwright. Missing, unsigned or tampered files yield null.
 */
export function loadTrustedState<T>(stateFile: string): TrustedState<T> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(stateFile, "utf8");
  } catch (e: any) {
    if (e?.code !== "ENOENT") {
      logger.warn(`[BrowserState] Cannot read browser state file: ${e}`);
    }
    return null;
  }

  try {
    const key = getSigningKey();
    const envelope = JSON.parse(raw);
    if (
      !envelope ||
      envelope.version !== STATE_FORMAT_VERSION ||
      typeof envelope.payload !== "string" ||
      typeof envelope.mac !== "string"
    ) {
      throw new Error("not a browser state file written by g-search-mcp");
    }
    const expected = Buffer.from(sign(envelope.payload, key), "hex");
    const actual = Buffer.from(envelope.mac, "hex");
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      throw new Error("signature mismatch");
    }
    const payload = JSON.parse(envelope.payload);
    if (
      !payload ||
      !payload.storageState ||
      !Array.isArray(payload.storageState.cookies) ||
      !Array.isArray(payload.storageState.origins)
    ) {
      throw new Error("malformed payload");
    }
    return {
      storageState: payload.storageState,
      savedState: (payload.savedState ?? {}) as T,
    };
  } catch (e) {
    logger.warn(
      `[BrowserState] Ignoring untrusted browser state file ${stateFile} (${e instanceof Error ? e.message : String(e)}), using a fresh profile`
    );
    return null;
  }
}

/**
 * Save browser state signed with the per-user key. The file is written to a new
 * private temporary file and renamed into place, so a pre-existing file or
 * symlink at the destination is replaced rather than written through.
 */
export function saveTrustedState<T>(
  stateFile: string,
  storageState: StorageState,
  savedState: T
): void {
  const key = getSigningKey();
  const payload = JSON.stringify({ storageState, savedState });
  const envelope = JSON.stringify({
    version: STATE_FORMAT_VERSION,
    payload,
    mac: sign(payload, key),
  });

  const dir = path.dirname(stateFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpFile = path.join(
    dir,
    `.${path.basename(stateFile)}.${crypto.randomBytes(8).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpFile, envelope, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmpFile, stateFile);
  } catch (e) {
    fs.rmSync(tmpFile, { force: true });
    throw e;
  }
}
