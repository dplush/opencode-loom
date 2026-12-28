import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalPath } from "./paths.ts";

const LOCK_FILE_SUFFIX = ".lock";
const BREAK_GUARD_SUFFIX = ".break";
const BREAK_GUARD_MAX_AGE_MS = 10_000;
const LOCK_TTL_MS = 15_000;
const LOCK_ACQUIRE_TIMEOUT_MS = 5_000;
const LOCK_RETRY_BASE_MS = 25;
const UNREADABLE_LOCK_GRACE_MS = 2_000;
/**
 * Upper bound for a lock owned by a live PID on this host. It is deliberately
 * much larger than `LOCK_TTL_MS`: an alive local PID normally proves ownership,
 * and only the (very unlikely) case of PID reuse can leave a stale lock whose
 * PID still exists. One hour bounds that case without stealing live work.
 */
const LOCK_LOCAL_MAX_AGE_MS = 60 * 60 * 1000;

export interface FileLockOptions {
  readonly acquireTimeoutMs?: number;
  readonly retryBaseMs?: number;
  readonly ttlMs?: number;
  readonly unreadableGraceMs?: number;
  readonly localMaxAgeMs?: number;
  readonly now?: () => number;
}

interface ResolvedLockTiming {
  readonly acquireTimeoutMs: number;
  readonly retryBaseMs: number;
  readonly ttlMs: number;
  readonly unreadableGraceMs: number;
  readonly localMaxAgeMs: number;
  readonly now: () => number;
}

interface LockDescriptor {
  readonly pid: number;
  readonly createdAt: number;
  readonly host?: string;
  readonly token?: string;
}

interface LockSnapshot {
  readonly raw: string;
  readonly mtimeMs: number;
}

export const STORE_LOCK_TIMEOUT_CODE = "STORE_LOCK_TIMEOUT";

export class StoreLockTimeoutError extends Error {
  readonly code = STORE_LOCK_TIMEOUT_CODE;
  readonly lockPath: string;
  readonly timeoutMs: number;

  constructor(lockPath: string, timeoutMs: number) {
    super(
      `No se pudo adquirir el bloqueo del estado en ${lockPath} tras ${timeoutMs} ms; ` +
        "no se ha modificado el estado.",
    );
    this.name = "StoreLockTimeoutError";
    this.lockPath = lockPath;
    this.timeoutMs = timeoutMs;
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function resolveTiming(options: FileLockOptions | undefined): ResolvedLockTiming {
  return {
    acquireTimeoutMs: normalizeMs(options?.acquireTimeoutMs, LOCK_ACQUIRE_TIMEOUT_MS),
    retryBaseMs: normalizeMs(options?.retryBaseMs, LOCK_RETRY_BASE_MS),
    ttlMs: normalizeMs(options?.ttlMs, LOCK_TTL_MS),
    unreadableGraceMs: normalizeMs(options?.unreadableGraceMs, UNREADABLE_LOCK_GRACE_MS),
    localMaxAgeMs: normalizeMs(options?.localMaxAgeMs, LOCK_LOCAL_MAX_AGE_MS),
    now: options?.now ?? Date.now,
  };
}

function resolveLockPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  const canonical = canonicalPath(resolved);
  return `${canonical === "" ? resolved : canonical}${LOCK_FILE_SUFFIX}`;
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
    const host = Reflect.get(parsed, "host");
    const token = Reflect.get(parsed, "token");
    if (typeof pid !== "number" || typeof createdAt !== "number") return undefined;
    return {
      pid,
      createdAt,
      ...(typeof host === "string" ? { host } : {}),
      ...(typeof token === "string" ? { token } : {}),
    };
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
 * A lock is stale when:
 * - its content is unreadable and older than the grace period (the owner creates
 *   the file with `O_EXCL` and writes the descriptor right after, so a fresh empty
 *   lock belongs to a live writer);
 * - it comes from another host and is older than `ttlMs` (we cannot check remote PIDs);
 * - it comes from this host and its PID is dead, or its PID is alive only because of
 *   PID reuse and the lock is older than the explicit, much larger `localMaxAgeMs`.
 */
function isStaleLock(snapshot: LockSnapshot, nowMs: number, timing: ResolvedLockTiming): boolean {
  const descriptor = parseLockDescriptor(snapshot.raw);
  if (descriptor === undefined) {
    return nowMs - snapshot.mtimeMs > timing.unreadableGraceMs;
  }
  const age = nowMs - descriptor.createdAt;
  const localOwner = descriptor.host === undefined || descriptor.host === os.hostname();
  if (localOwner) {
    if (!isPidAlive(descriptor.pid)) return true;
    return age > timing.localMaxAgeMs;
  }
  return age > timing.ttlMs;
}

/**
 * Removes a stale lock while holding an exclusive `<lock>.break` guard.
 *
 * Only a breaker may remove a lock it does not own, and breakers exclude each other
 * through the guard. The staleness check is repeated under the guard, so between that
 * check and the removal nobody else can delete the stale file, and `O_EXCL` keeps
 * anyone from replacing it: a live lock is never moved or deleted, not even briefly.
 *
 * Returns true when the caller may retry at once, false when it should back off.
 */
async function breakStaleLock(lockPath: string, timing: ResolvedLockTiming): Promise<boolean> {
  const observed = await readLockSnapshot(lockPath);
  if (observed === undefined) return true;
  if (!isStaleLock(observed, timing.now(), timing)) return false;

  const guardPath = `${lockPath}${BREAK_GUARD_SUFFIX}`;
  try {
    await fs.writeFile(guardPath, "", { flag: "wx" });
  } catch (error) {
    if (errorCode(error) === "EEXIST") await removeAbandonedGuard(guardPath);
    return false;
  }
  try {
    const current = await readLockSnapshot(lockPath);
    if (current === undefined) return true;
    if (!isStaleLock(current, timing.now(), timing)) return false;
    await fs.rm(lockPath, { force: true });
    return true;
  } finally {
    await fs.rm(guardPath, { force: true }).catch(() => undefined);
  }
}

/** A guard only outlives its few syscalls when the breaker crashed while holding it. */
async function removeAbandonedGuard(guardPath: string): Promise<void> {
  try {
    const stat = await fs.stat(guardPath);
    if (Date.now() - stat.mtimeMs > BREAK_GUARD_MAX_AGE_MS) {
      await fs.rm(guardPath, { force: true });
    }
  } catch {
    // Already gone, or not removable right now: the caller backs off and retries.
  }
}

/** Deletes the lock only while it still carries this acquisition's token. */
async function releaseOwnedLock(lockPath: string, token: string): Promise<void> {
  const current = await readLockSnapshot(lockPath);
  if (current === undefined || parseLockDescriptor(current.raw)?.token !== token) return;
  await fs.rm(lockPath, { force: true }).catch(() => undefined);
}

/**
 * Acquires an advisory cross-process lock for `filePath` (a sibling `<filePath>.lock`
 * created with `O_EXCL`). Returns a release function that removes the lock only if
 * its unique acquisition token still matches. When the lock cannot be acquired within
 * `acquireTimeoutMs` (5 s by default), it throws `StoreLockTimeoutError` instead of
 * degrading to an unlocked write. Timing values are injectable for tests without
 * changing the defaults.
 *
 * Orphaned locks (dead local pid, remote lock older than TTL, or local lock older
 * than the explicit PID-reuse bound) are broken under an exclusive guard.
 */
export async function acquireFileLock(
  filePath: string,
  options?: FileLockOptions,
): Promise<() => Promise<void>> {
  const timing = resolveTiming(options);
  const lockPath = resolveLockPath(filePath);
  await fs.mkdir(path.dirname(lockPath), { recursive: true }).catch(() => undefined);
  const deadline = timing.now() + timing.acquireTimeoutMs;
  let attempt = 0;
  while (true) {
    const token = crypto.randomBytes(16).toString("hex");
    try {
      await fs.writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          createdAt: timing.now(),
          host: os.hostname(),
          token,
        }),
        { encoding: "utf8", flag: "wx" },
      );
      return async () => {
        await releaseOwnedLock(lockPath, token);
      };
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        const broke = await breakStaleLock(lockPath, timing).catch(() => false);
        if (broke) {
          if (timing.now() >= deadline) {
            throw new StoreLockTimeoutError(lockPath, timing.acquireTimeoutMs);
          }
          continue;
        }
      }
      if (timing.now() >= deadline) {
        throw new StoreLockTimeoutError(lockPath, timing.acquireTimeoutMs);
      }
      attempt += 1;
      const backoff = timing.retryBaseMs * Math.min(attempt, 8);
      const jitter = Math.floor(Math.random() * timing.retryBaseMs);
      const remaining = deadline - timing.now();
      if (remaining <= 0) {
        throw new StoreLockTimeoutError(lockPath, timing.acquireTimeoutMs);
      }
      await delay(Math.min(backoff + jitter, remaining));
      if (timing.now() >= deadline) {
        throw new StoreLockTimeoutError(lockPath, timing.acquireTimeoutMs);
      }
    }
  }
}
