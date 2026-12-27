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

const UNREADABLE_LOCK_GRACE_MS = 2_000;

interface LockSnapshot {
  readonly raw: string;
  readonly mtimeMs: number;
}

async function readLockSnapshot(lockPath: string): Promise<LockSnapshot | undefined> {
  try {
    const [raw, stat] = await Promise.all([fs.readFile(lockPath, "utf8"), fs.stat(lockPath)]);
    return { raw, mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  }
}

function parseLockDescriptor(raw: string): LockDescriptor | undefined {
  try {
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

/**
 * Returns the snapshot of a lock judged stale, or undefined when the lock is live or
 * already gone. A lock whose content cannot be parsed is only stale once it is older
 * than `UNREADABLE_LOCK_GRACE_MS`: the owner creates the file with `O_EXCL` and writes
 * its descriptor right after, so a fresh empty lock belongs to a live writer.
 */
async function findStaleLock(lockPath: string, nowMs: number): Promise<LockSnapshot | undefined> {
  const snapshot = await readLockSnapshot(lockPath);
  if (snapshot === undefined) return undefined;
  const descriptor = parseLockDescriptor(snapshot.raw);
  if (descriptor === undefined) {
    return nowMs - snapshot.mtimeMs > UNREADABLE_LOCK_GRACE_MS ? snapshot : undefined;
  }
  if (nowMs - descriptor.createdAt > LOCK_TTL_MS) return snapshot;
  return isPidAlive(descriptor.pid) ? undefined : snapshot;
}

async function removeLockIfUnchanged(lockPath: string, stale: LockSnapshot): Promise<void> {
  const current = await readLockSnapshot(lockPath);
  if (current === undefined || current.raw !== stale.raw || current.mtimeMs !== stale.mtimeMs) return;
  await fs.rm(lockPath, { force: true }).catch(() => undefined);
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
      if (errorCode(error) === "EEXIST") {
        const stale = await findStaleLock(lockPath, Date.now());
        if (stale) {
          await removeLockIfUnchanged(lockPath, stale);
          continue;
        }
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
