import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const LOCK_FILE_SUFFIX = ".lock";
const LOCK_TTL_MS = 15_000;
const LOCK_ACQUIRE_TIMEOUT_MS = 5_000;
const LOCK_RETRY_BASE_MS = 25;

interface LockDescriptor {
  readonly pid: number;
  readonly createdAt: number;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readLockDescriptor(lockPath: string): Promise<LockDescriptor | undefined> {
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const pid = Reflect.get(parsed, "pid");
    const createdAt = Reflect.get(parsed, "createdAt");
    if (typeof pid !== "number" || typeof createdAt !== "number") return undefined;
    return { pid, createdAt };
  } catch {
    return undefined;
  }
}

/**
 * Best-effort liveness check. `process.kill(pid, 0)` returns without throwing when
 * the process exists; it throws `ESRCH` when it does not. We treat `EPERM` (exists but
 * cannot be signalled) as alive so a live lock is never torn down prematurely.
 */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

async function isStaleLock(lockPath: string, nowMs: number): Promise<boolean> {
  const descriptor = await readLockDescriptor(lockPath);
  if (descriptor === undefined) return true;
  if (nowMs - descriptor.createdAt > LOCK_TTL_MS) return true;
  return !isPidAlive(descriptor.pid);
}

/**
 * Acquires an advisory cross-process lock for `filePath` (a sibling `<filePath>.lock`
 * created with `O_EXCL`). Returns a release function. When the lock cannot be acquired
 * within `LOCK_ACQUIRE_TIMEOUT_MS`, it degrades to a no-op release so the caller never
 * blocks indefinitely; contention beyond that is extremely unlikely given the in-process
 * write chain already serializes mutations per path.
 *
 * Orphaned locks (dead pid or older than `LOCK_TTL_MS`) are broken and retried.
 */
export async function acquireFileLock(filePath: string): Promise<() => Promise<void>> {
  const lockPath = `${filePath}${LOCK_FILE_SUFFIX}`;
  await fs.mkdir(path.dirname(filePath), { recursive: true }).catch(() => undefined);
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  let attempt = 0;
  while (true) {
    try {
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, createdAt: Date.now(), host: os.hostname() }),
        { encoding: "utf8", flag: "wx" },
      );
      return async () => {
        await fs.rm(lockPath, { force: true }).catch(() => undefined);
      };
    } catch (error) {
      if (errorCode(error) === "EEXIST" && (await isStaleLock(lockPath, Date.now()))) {
        await fs.rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        return async () => undefined;
      }
      attempt += 1;
      const backoff = LOCK_RETRY_BASE_MS * Math.min(attempt, 8);
      const jitter = Math.floor(Math.random() * LOCK_RETRY_BASE_MS);
      await delay(backoff + jitter);
    }
  }
}
