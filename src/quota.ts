import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prop, readBool, readNumber, readString } from "./server-helpers.ts";

const READ_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
/** A fresh Antigravity read starts a heavy process, so the meter runs at most this often. */
export const QUOTA_MAX_AGE_MS = 10 * 60 * 1000;
const FORCED_MIN_AGE_MS = 5000;
const MAX_PROVIDERS = 20;
const MAX_WINDOWS = 20;

export interface QuotaWindow {
  readonly id: string;
  readonly label: string;
  readonly minutes: number | null;
  readonly usedPct: number;
  readonly resetsAt: number | null;
}

export interface QuotaProvider {
  readonly id: string;
  readonly name: string;
  readonly available: boolean;
  readonly official: boolean;
  readonly stale: boolean;
  readonly fetchedAt: number | null;
  readonly balanceAmount: number | null;
  readonly balanceCurrency: string | null;
  readonly errorCode: string | null;
  readonly windows: readonly QuotaWindow[];
}

export interface QuotaStatus {
  readonly configured: boolean;
  readonly refreshing: boolean;
  readonly error: string | null;
  readonly readAt: number | null;
  readonly providers: readonly QuotaProvider[];
}

export type QuotaRunner = (command: readonly string[], signal: AbortSignal) => Promise<string>;

export interface QuotaServiceDeps {
  readonly nowMs: () => number;
  readonly signal: AbortSignal;
  readonly configPath?: string;
  readonly run?: QuotaRunner;
}

export function defaultQuotaConfigPath(): string {
  return path.join(os.homedir(), ".config", "opencode", "loom-quota.json");
}

/** `5h`, `7d`, `weekly`... to minutes. */
export function quotaWindowMinutes(value: string | undefined): number | null {
  const text = value?.trim().toLowerCase() ?? "";
  if (text === "daily") return 1440;
  if (text === "weekly") return 10_080;
  if (text === "monthly") return 43_200;
  const match = /^(\d{1,4})([hd])$/.exec(text);
  if (!match) return null;
  const amount = Number(match[1]);
  return amount > 0 ? amount * (match[2] === "h" ? 60 : 1440) : null;
}

function parseWindow(raw: unknown): QuotaWindow | undefined {
  const usedPct = readNumber(raw, "used_pct");
  // A missing figure is unknown, never zero: zero would read as a full quota.
  if (usedPct === undefined || !Number.isFinite(usedPct)) return undefined;
  const id = readString(raw, "id") ?? "";
  const resetsAt = Date.parse(readString(raw, "resets_at") ?? "");
  return {
    id,
    label: readString(raw, "label") || id,
    minutes: quotaWindowMinutes(readString(raw, "window")),
    usedPct: Math.min(100, Math.max(0, usedPct)),
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
  };
}

function parseProvider(raw: unknown): QuotaProvider | undefined {
  const id = readString(raw, "provider_id")?.trim();
  const status = readString(raw, "status");
  if (!id || status === "disabled") return undefined;
  const rawWindows = prop(raw, "windows");
  const windows: QuotaWindow[] = [];
  for (const item of Array.isArray(rawWindows) ? rawWindows.slice(0, MAX_WINDOWS) : []) {
    const window = parseWindow(item);
    if (window) windows.push(window);
  }
  const balance = readNumber(raw, "balance_amount");
  const balanceAmount = balance !== undefined && Number.isFinite(balance) ? balance : null;
  const fetchedAt = readNumber(raw, "fetched_at");
  return {
    id,
    name: readString(raw, "display_name") || id,
    available: status !== "unavailable" && (windows.length > 0 || balanceAmount !== null),
    official: readBool(raw, "official") !== false,
    stale: readBool(raw, "stale") === true,
    fetchedAt: fetchedAt !== undefined && fetchedAt > 0 ? fetchedAt * 1000 : null,
    balanceAmount,
    balanceCurrency: readString(raw, "balance_currency") ?? null,
    errorCode: readString(raw, "error_code") ?? null,
    windows,
  };
}

export function parseQuotaSnapshot(text: string): QuotaProvider[] {
  const json: unknown = JSON.parse(text);
  const raw = prop(json, "providers");
  if (prop(json, "schema_version") !== 1 || !Array.isArray(raw)) throw new Error("unsupported schema");
  const providers: QuotaProvider[] = [];
  for (const item of raw.slice(0, MAX_PROVIDERS)) {
    const provider = parseProvider(item);
    if (provider) providers.push(provider);
  }
  return providers;
}

/** The meter is opt-in: without this file Loom runs nothing and reads no credential. */
async function readQuotaCommand(configPath: string): Promise<string[] | undefined> {
  let text: string;
  try {
    text = await fs.readFile(configPath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const json: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    const raw = prop(json, "command");
    if (!Array.isArray(raw)) return undefined;
    const command = raw.filter((part): part is string => typeof part === "string");
    const program = command[0];
    if (command.length !== raw.length || !program || !path.isAbsolute(program)) return undefined;
    return command;
  } catch {
    return undefined;
  }
}

const runMeter: QuotaRunner = (command, signal) =>
  new Promise((resolve, reject) => {
    const [program = "", ...args] = command;
    execFile(
      program,
      args,
      { signal, timeout: READ_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

export function createQuotaService(deps: QuotaServiceDeps) {
  const configPath = deps.configPath ?? defaultQuotaConfigPath();
  const run = deps.run ?? runMeter;
  let providers: readonly QuotaProvider[] = [];
  let readAt: number | null = null;
  let error: string | null = null;
  let attemptedAt = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | undefined;

  const refresh = async (command: readonly string[]): Promise<void> => {
    try {
      providers = parseQuotaSnapshot(await run(command, deps.signal));
      readAt = deps.nowMs();
      error = null;
    } catch {
      // The message may carry command output, so only a fixed text leaves the server.
      error = "No se pudieron leer las cuotas";
    } finally {
      running = undefined;
    }
  };

  /** Answers at once with the last reading and refreshes it behind: a read can take 15 s. */
  const read = async (force: boolean): Promise<QuotaStatus> => {
    const command = await readQuotaCommand(configPath);
    if (!command) {
      return { configured: false, refreshing: false, error: null, readAt: null, providers: [] };
    }
    const age = deps.nowMs() - attemptedAt;
    if (!running && !deps.signal.aborted && age >= (force ? FORCED_MIN_AGE_MS : QUOTA_MAX_AGE_MS)) {
      attemptedAt = deps.nowMs();
      running = refresh(command);
    }
    return { configured: true, refreshing: running !== undefined, error, readAt, providers };
  };

  return {
    read,
    /** Resolves when the read in progress ends. */
    settled: async (): Promise<void> => {
      await running;
    },
  };
}

export type QuotaService = ReturnType<typeof createQuotaService>;
