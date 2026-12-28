import fs from "node:fs/promises";
import path from "node:path";
import { canonicalPath } from "./paths.ts";
import type { ProjectRecord, ThreadStatus } from "./types.ts";

export type SafePathResult = { readonly resolvedPath: string } | { readonly error: string };

export type GuardResult = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

const COORDINATOR_ONLY_TOOLS = new Set<string>([
  "project_spawn_thread",
  "project_suggest_threads",
  "project_send_to_thread",
  "project_resolve_thread",
  "project_cleanup_threads",
  "project_message_project",
  "project_read_project",
  "project_manage_external_thread",
  "project_schedule_task",
  "project_snooze_thread",
  "project_propose_setup",
  // v0.12: cross-project read surfaces leak data from every project in the
  // workspace, so they are restricted to the Project Coordinator (F2).
  "project_workspace_overview",
  "project_read_thread",
]);

function isEnoentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT";
}

function normalizeForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInside(baseDir: string, candidatePath: string): boolean {
  const normBase = normalizeForCompare(baseDir);
  const normTarget = normalizeForCompare(candidatePath);
  const rel = path.relative(normBase, normTarget);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

const MAX_SYMLINK_HOPS = 40;

async function resolveWithExistingAncestor(
  targetPath: string,
  depth: number = 0,
): Promise<string> {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new Error("Too many symbolic link levels.");
  }

  const absolute = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = absolute;

  while (true) {
    try {
      const real = await fs.realpath(cursor);
      return trailingSegments.length === 0
        ? real
        : path.join(real, ...trailingSegments);
    } catch (error) {
      if (!isEnoentError(error)) {
        throw error;
      }

      // Check if cursor itself is a dangling symlink (lstat succeeds where realpath fails with ENOENT).
      try {
        const stat = await fs.lstat(cursor);
        if (stat.isSymbolicLink()) {
          const linkTarget = await fs.readlink(cursor);
          const resolvedLink = path.resolve(path.dirname(cursor), linkTarget);
          const resolvedTarget = await resolveWithExistingAncestor(resolvedLink, depth + 1);
          return trailingSegments.length === 0
            ? resolvedTarget
            : path.join(resolvedTarget, ...trailingSegments);
        }
      } catch (lstatError) {
        if (!isEnoentError(lstatError)) {
          throw lstatError;
        }
      }

      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return absolute;
      }
      trailingSegments.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

export async function resolveSafeArtifactPath(
  projectDir: string,
  rawPath: string,
): Promise<SafePathResult> {
  const trimmedDir = projectDir.trim();
  const trimmedRaw = rawPath.trim();

  if (!trimmedDir) {
    return { error: "Project directory cannot be empty." };
  }
  if (!trimmedRaw) {
    return { error: "Artifact path cannot be empty." };
  }
  if (trimmedDir.includes("\0") || trimmedRaw.includes("\0")) {
    return { error: "Artifact path cannot contain null bytes." };
  }

  const segments = trimmedRaw.split(/[\\/]+/);
  if (segments.includes("..")) {
    return { error: "Artifact path cannot contain '..' traversal segments." };
  }

  if (/^[a-zA-Z]:(?![\\/])/.test(trimmedRaw)) {
    return { error: "Artifact path cannot use drive-relative syntax." };
  }

  const looksWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(trimmedRaw) || trimmedRaw.startsWith("\\");
  if (process.platform !== "win32" && looksWindowsAbsolute) {
    return { error: "Artifact path is outside the project directory." };
  }

  const baseDir = path.resolve(trimmedDir);
  const isAbs =
    path.isAbsolute(trimmedRaw) || looksWindowsAbsolute || trimmedRaw.startsWith("/");
  const candidatePath = isAbs ? path.resolve(trimmedRaw) : path.resolve(baseDir, trimmedRaw);

  if (!isPathInside(baseDir, candidatePath)) {
    let canonicalBase: string;
    try {
      canonicalBase = await resolveWithExistingAncestor(baseDir);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: `Failed to resolve project directory: ${reason}` };
    }

    let canonicalCandidate: string;
    try {
      canonicalCandidate = await fs.realpath(candidatePath);
    } catch (error) {
      if (!isEnoentError(error)) {
        const reason = error instanceof Error ? error.message : String(error);
        return { error: `Failed to resolve artifact path: ${reason}` };
      }
      try {
        canonicalCandidate = await resolveWithExistingAncestor(candidatePath);
      } catch (parentError) {
        const reason = parentError instanceof Error ? parentError.message : String(parentError);
        return { error: `Failed to resolve artifact parent directory: ${reason}` };
      }
    }

    if (
      !isPathInside(
        canonicalPath(canonicalBase),
        canonicalPath(canonicalCandidate),
      )
    ) {
      return { error: "Artifact path resolves outside the project directory." };
    }
  }

  let realBase: string;
  try {
    realBase = await resolveWithExistingAncestor(baseDir);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { error: `Failed to resolve project directory: ${reason}` };
  }

  let realCandidate: string;
  try {
    realCandidate = await fs.realpath(candidatePath);
  } catch (error) {
    if (!isEnoentError(error)) {
      const reason = error instanceof Error ? error.message : String(error);
      return { error: `Failed to resolve artifact path: ${reason}` };
    }
    try {
      realCandidate = await resolveWithExistingAncestor(candidatePath);
    } catch (parentError) {
      const reason = parentError instanceof Error ? parentError.message : String(parentError);
      return { error: `Failed to resolve artifact parent directory: ${reason}` };
    }
  }

  if (
    !isPathInside(
      canonicalPath(realBase),
      canonicalPath(realCandidate),
    )
  ) {
    return { error: "Artifact path escapes the project directory via symlink." };
  }

  return { resolvedPath: realCandidate };
}

// Secret-like variable names. The keyword is allowed anywhere in the name
// (not just as a suffix), so AWS_ACCESS_KEY_ID, SECRET_KEY_BASE and
// GITHUB_TOKEN_ENV are redacted too (F4). Hyphens are accepted as separators
// (X-Api-Key) and bare PASS must be a whole word (DB_PASS, not compass).
// Name quantifiers are bounded and anchored to token starts, preventing
// catastrophic backtracking on long inputs.
const ENV_ASSIGNMENT_REGEX =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,128}(?:CONNECTION[_-]?STRING|DATABASE[_-]?URL|REDIS[_-]?URL|MONGO(?:DB)?[_-]?URI|SIGNING[_-]?KEY|REFRESH[_-]?TOKEN|CLIENT[_-]?SECRET|CLIENT[_-]?ID|PRIVATE[_-]?KEY|ACCESS[_-]?TOKEN|ACCESS[_-]?KEY|AUTH[_-]?TOKEN|AUTHORIZATION|SECRET[_-]?KEY|API[_-]?KEY|PASSWORD|PASSWD|SECRET|TOKEN|JWT|DSN|(?<![A-Za-z])PASS(?![A-Za-z]))[A-Za-z0-9_-]{0,128})([ \t]*=(?![=>])[ \t]*)((?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|`(?:[^`\\\r\n]|\\[^\r\n])*`|(?:(?!<\/?worker-data\b)[^\s\r\n`])+))/gi;
const ENV_COLON_REGEX =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,128}(?:CONNECTION[_-]?STRING|DATABASE[_-]?URL|REDIS[_-]?URL|MONGO(?:DB)?[_-]?URI|SIGNING[_-]?KEY|REFRESH[_-]?TOKEN|CLIENT[_-]?SECRET|CLIENT[_-]?ID|PRIVATE[_-]?KEY|ACCESS[_-]?TOKEN|ACCESS[_-]?KEY|AUTH[_-]?TOKEN|AUTHORIZATION|SECRET[_-]?KEY|API[_-]?KEY|PASSWORD|PASSWD|SECRET|TOKEN|JWT|DSN|(?<![A-Za-z])PASS(?![A-Za-z]))[A-Za-z0-9_-]{0,128})([ \t]*:(?!:)[ \t]*)((?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|`(?:[^`\\\r\n]|\\[^\r\n])*`|(?:(?!<\/?worker-data\b)[^\s\r\n`,}])+))/gi;
const AUTHORIZATION_HEADER_REGEX = /\b(Authorization)([ \t]*:[ \t]*)((?:(?!<\/?worker-data\b)[^\r\n])+)/gi;
const URL_CREDENTIALS_REGEX = /\b([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)([^\s/@:]*):([^\s/@]+)@/g;

const PEM_BEGIN_REGEX = /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?)-----/g;

// A key cut off before its END marker (truncated summaries, streamed output).
const TRUNCATED_PEM_REGEX =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?:\s|\\r|\\n)+[A-Za-z0-9+/=]{16,})+/g;

// JSON-quoted header names ("Authorization": "Basic ...") do not match the plain header rule.
const AUTHORIZATION_BASIC_REGEX =
  /\b(Authorization["']?[ \t]*[:=][ \t]*["']?Basic)[ \t]+[A-Za-z0-9+/=_-]{4,}/gi;

const COOKIE_HEADER_REGEX =
  /\b((?:Set-)?Cookie["']?[ \t]*:[ \t]*)(?:"[^"\r\n=]*=[^"\r\n]*"|'[^'\r\n=]*=[^'\r\n]*'|[^\s\r\n"'`<=;]+=(?:(?!<\/?worker-data\b)[^\r\n"'`])*)/gi;

const TYPE_WORDS = new Set<string>([
  "string",
  "number",
  "boolean",
  "any",
  "unknown",
  "void",
  "never",
  "object",
  "bigint",
  "symbol",
  "undefined",
  "null",
  "true",
  "false",
]);

const TOKEN_COUNT_NAME_REGEX =
  /^(?:max|min|total|limit|count|num|number|average|avg)[a-z_-]*tokens?$|^tokens?[_-](?:limit|count|budget|max)$/;

function isBenignColonValue(name: string, value: string): boolean {
  if (value.startsWith('"') || value.startsWith("'") || value.startsWith("`")) {
    return false;
  }
  const trimmed = value.replace(/[;,.)]+$/, "");
  if (TYPE_WORDS.has(trimmed.toLowerCase())) return true;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return TOKEN_COUNT_NAME_REGEX.test(name.toLowerCase());
  }
  return false;
}

function redactAssignment(_match: string, name: string, separator: string): string {
  return `${name}${separator}[REDACTED]`;
}

function redactColon(
  match: string,
  name: string,
  separator: string,
  value: string,
): string {
  if (isBenignColonValue(name, value)) return match;
  return `${name}${separator}[REDACTED]`;
}

const BEARER_TOKEN_REGEX =
  /\b(Bearer)[ \t]+(?=[A-Za-z0-9._~+/-]*[0-9._+/=-]|[A-Za-z0-9._~+/-]{16,})[A-Za-z0-9._~+/-]+=*/gi;

const GITHUB_TOKEN_REGEX = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}\b/g;
const GITHUB_PAT_REGEX = /\bgithub_pat_[A-Za-z0-9_]{6,}\b/g;
const SK_TOKEN_REGEX = /(?<![A-Za-z0-9_-])sk-(?:ant-[A-Za-z0-9_-]{6,}|[A-Za-z0-9_-]{8,})/g;
const STRIPE_SECRET_KEY_REGEX = /\bsk_(?:live|test)_[A-Za-z0-9_-]{6,}/g;
const GITLAB_TOKEN_REGEX = /\bglpat-[A-Za-z0-9_-]{6,}/g;
const GOOGLE_API_KEY_REGEX = /\bAIza[A-Za-z0-9_-]{6,}\b/g;
const SLACK_TOKEN_REGEX = /\bxox[bpars]-[A-Za-z0-9-]{6,}\b/g;

const WIN_USER_PATH_REGEX = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>|;,)]+/gi;
const MAC_USER_PATH_REGEX = /(?<=^|[\s"'`(=:,[{<])\/Users\/[^/\s"'`<>|;,)]+/g;
const LINUX_USER_PATH_REGEX = /(?<=^|[\s"'`(=:,[{<])\/home\/[^/\s"'`<>|;,)]+/g;

function redactPemBlocks(text: string): string {
  if (!text.includes("PRIVATE KEY")) return text;
  const endFloor = text.lastIndexOf("-----END ");
  if (endFloor === -1) return text;

  let out = "";
  let cursor = 0;
  const missingEnd = new Set<string>();
  PEM_BEGIN_REGEX.lastIndex = 0;

  while (true) {
    const match = PEM_BEGIN_REGEX.exec(text);
    if (!match) break;
    const start = match.index;
    if (start < cursor) continue;
    const bodyStart = start + match[0].length;
    if (bodyStart > endFloor) break;
    const label = match[1];
    if (!label || missingEnd.has(label)) continue;
    const endMarker = `-----END ${label}-----`;
    const endIdx = text.indexOf(endMarker, bodyStart);
    if (endIdx === -1) {
      missingEnd.add(label);
      continue;
    }
    out += `${text.slice(cursor, start)}[REDACTED]`;
    cursor = endIdx + endMarker.length;
    PEM_BEGIN_REGEX.lastIndex = cursor;
  }

  if (cursor === 0) return text;
  return out + text.slice(cursor);
}

export function redactSensitiveText(text: string): string {
  if (!text) return text;
  return redactPemBlocks(text)
    .replace(TRUNCATED_PEM_REGEX, "[REDACTED]")
    .replace(AUTHORIZATION_BASIC_REGEX, "$1 [REDACTED]")
    .replace(COOKIE_HEADER_REGEX, "$1[REDACTED]")
    .replace(AUTHORIZATION_HEADER_REGEX, "$1$2[REDACTED]")
    .replace(URL_CREDENTIALS_REGEX, "$1[REDACTED]@")
    .replace(ENV_ASSIGNMENT_REGEX, redactAssignment)
    .replace(ENV_COLON_REGEX, redactColon)
    .replace(BEARER_TOKEN_REGEX, "$1 [REDACTED]")
    .replace(GITHUB_TOKEN_REGEX, "[REDACTED]")
    .replace(GITHUB_PAT_REGEX, "[REDACTED]")
    .replace(SK_TOKEN_REGEX, "[REDACTED]")
    .replace(STRIPE_SECRET_KEY_REGEX, "[REDACTED]")
    .replace(GITLAB_TOKEN_REGEX, "[REDACTED]")
    .replace(GOOGLE_API_KEY_REGEX, "[REDACTED]")
    .replace(SLACK_TOKEN_REGEX, "[REDACTED]")
    .replace(WIN_USER_PATH_REGEX, "<home>")
    .replace(MAC_USER_PATH_REGEX, "<home>")
    .replace(LINUX_USER_PATH_REGEX, "<home>");
}

export function isCoordinatorOnlyTool(toolName: string): boolean {
  return COORDINATOR_ONLY_TOOLS.has(toolName);
}

const WORKER_DATA_OPEN = "<worker-data>";
const WORKER_DATA_CLOSE = "</worker-data>";
const WORKER_DATA_CLOSE_PATTERN = /<\s*\/\s*worker-data\s*>/gi;

/**
 * Wraps text written by a worker thread (subtitle, summary, waiting reason,
 * shared memory) so it is injected into the Coordinator or sibling-worker
 * context as opaque data instead of instructions.
 *
 * The content is wrapped in `<worker-data>` delimiters and any occurrence of
 * the closing delimiter inside the text is neutralized, so a malicious or
 * prompt-injected worker cannot close the data block and escape into
 * instruction space (F1).
 */
export function quoteWorkerData(text: string): string {
  if (!text) return text;
  const neutralized = text.replace(WORKER_DATA_CLOSE_PATTERN, "<\\/worker-data>");
  return `${WORKER_DATA_OPEN}${neutralized}${WORKER_DATA_CLOSE}`;
}

/**
 * Returns true when `sessionID` is the coordinator session of `project`.
 * Used by slash commands (`/btw`, `/fork`) to apply the same role gate as
 * `isCoordinatorOnlyTool` (F3): a worker session that resolves to a project
 * via the thread fallback is not its coordinator.
 */
export function isCoordinatorSession(
  project: Pick<ProjectRecord, "coordinatorSessionID"> | undefined,
  sessionID: string,
): boolean {
  return project !== undefined && project.coordinatorSessionID === sessionID;
}

interface HopRecord {
  readonly fromProjectID: string;
  readonly toProjectID: string;
  readonly timestamp: number;
}

export interface CrossProjectLoopGuardOptions {
  readonly maxHops?: number;
  readonly windowMs?: number;
  readonly bounceWindowMs?: number;
}

export class CrossProjectLoopGuard {
  readonly #maxHops: number;
  readonly #windowMs: number;
  readonly #bounceWindowMs: number;
  readonly #hopsByPair = new Map<string, HopRecord[]>();

  constructor(options: CrossProjectLoopGuardOptions = {}) {
    this.#maxHops = options.maxHops ?? 3;
    this.#windowMs = options.windowMs ?? 5 * 60 * 1000;
    this.#bounceWindowMs = options.bounceWindowMs ?? 60 * 1000;
  }

  #pairKey(a: string, b: string): string {
    return a < b ? `${a}::${b}` : `${b}::${a}`;
  }

  checkAndRecord(
    fromProjectID: string,
    toProjectID: string,
    now: number = Date.now(),
  ): GuardResult {
    const from = fromProjectID.trim();
    const to = toProjectID.trim();
    if (!from || !to) {
      return { allowed: false, reason: "Source and target project IDs are required." };
    }
    if (from === to) {
      return { allowed: false, reason: "Self-directed cross-project message is not allowed." };
    }

    const key = this.#pairKey(from, to);
    const existing = this.#hopsByPair.get(key) ?? [];
    const active = existing.filter((entry) => now - entry.timestamp < this.#windowMs);

    const immediateBounce = active.find(
      (entry) =>
        entry.fromProjectID === to &&
        entry.toProjectID === from &&
        now - entry.timestamp >= 0 &&
        now - entry.timestamp < this.#bounceWindowMs,
    );
    if (immediateBounce) {
      this.#hopsByPair.set(key, active);
      return {
        allowed: false,
        reason: `Immediate cross-project cycle detected (${to} -> ${from} -> ${to} within ${Math.round(this.#bounceWindowMs / 1000)}s).`,
      };
    }

    if (active.length >= this.#maxHops) {
      this.#hopsByPair.set(key, active);
      return {
        allowed: false,
        reason: `Cross-project hop limit exceeded (${this.#maxHops} hops within ${Math.round(this.#windowMs / 60000)} minutes).`,
      };
    }

    active.push({ fromProjectID: from, toProjectID: to, timestamp: now });
    this.#hopsByPair.set(key, active);
    return { allowed: true };
  }

  clear(): void {
    this.#hopsByPair.clear();
  }
}

interface ThreadNotifyState {
  timestamps: number[];
  lastNotifiedAt?: number;
  lastStatus?: string;
}

export interface NotifyCooldownGuardOptions {
  readonly cooldownMs?: number;
  readonly maxPerWindow?: number;
  readonly windowMs?: number;
}

export class NotifyCooldownGuard {
  readonly #cooldownMs: number;
  readonly #maxPerWindow: number;
  readonly #windowMs: number;
  readonly #stateByThread = new Map<string, ThreadNotifyState>();

  constructor(options: NotifyCooldownGuardOptions = {}) {
    this.#cooldownMs = options.cooldownMs ?? 5 * 1000;
    this.#maxPerWindow = options.maxPerWindow ?? 20;
    this.#windowMs = options.windowMs ?? 10 * 60 * 1000;
  }

  checkAndRecord(
    threadID: string,
    status?: ThreadStatus | string,
    now: number = Date.now(),
  ): GuardResult {
    const id = threadID.trim();
    if (!id) {
      return { allowed: false, reason: "Thread ID is required." };
    }

    const current = this.#stateByThread.get(id) ?? { timestamps: [] };
    const active = current.timestamps.filter((ts) => now - ts < this.#windowMs);
    current.timestamps = active;

    if (active.length >= this.#maxPerWindow) {
      this.#stateByThread.set(id, current);
      return {
        allowed: false,
        reason: `Notification rate limit exceeded (${this.#maxPerWindow} within ${Math.round(this.#windowMs / 60000)} minutes) for thread ${id}.`,
      };
    }

    const inCooldown =
      current.lastNotifiedAt !== undefined &&
      now - current.lastNotifiedAt >= 0 &&
      now - current.lastNotifiedAt < this.#cooldownMs;
    const isPriorityTransition =
      (status === "waiting_on_you" || status === "resolved") && current.lastStatus !== status;

    if (inCooldown && !isPriorityTransition) {
      this.#stateByThread.set(id, current);
      return {
        allowed: false,
        reason: `Notification cooldown active (${Math.round(this.#cooldownMs / 1000)}s) for thread ${id}.`,
      };
    }

    active.push(now);
    current.lastNotifiedAt = now;
    if (status !== undefined) {
      current.lastStatus = status;
    }
    this.#stateByThread.set(id, current);
    return { allowed: true };
  }

  clear(threadID?: string): void {
    if (threadID !== undefined) {
      this.#stateByThread.delete(threadID.trim());
      return;
    }
    this.#stateByThread.clear();
  }
}
