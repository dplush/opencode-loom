import { getArray, getBool, getNumber, getProp, getString, unwrapRpc } from "./parsers-common";
import { goProvider, type GoMeter, type QuotaProviderView, type QuotaWindowView } from "./quota-model";

/** Also moves the countdowns, so it stays short: the server decides when to run the meter. */
const POLL_SECONDS = 120;
const REFRESHING_POLL_SECONDS = 4;
const UNCONFIGURED_POLL_SECONDS = 600;
const GO_MAX_AGE_MS = 5 * 60 * 1000;

export interface QuotaState {
  configured: boolean;
  refreshing: boolean;
  error: string | null;
  readAt: number | null;
  providers: QuotaProviderView[];
}

export interface QuotaController {
  state(): QuotaState;
  refresh(force: boolean): void;
  dispose(): void;
}

function parseWindow(raw: unknown): QuotaWindowView | null {
  const id = getString(raw, "id");
  const usedPct = getNumber(raw, "usedPct");
  if (id === undefined || usedPct === undefined) return null;
  return {
    id,
    label: getString(raw, "label") ?? id,
    minutes: getNumber(raw, "minutes") ?? null,
    usedPct,
    resetsAt: getNumber(raw, "resetsAt") ?? null,
  };
}

function parseProvider(raw: unknown): QuotaProviderView | null {
  const id = getString(raw, "id");
  if (!id) return null;
  const windows: QuotaWindowView[] = [];
  for (const item of getArray(raw, "windows") ?? []) {
    const window = parseWindow(item);
    if (window) windows.push(window);
  }
  return {
    id,
    name: getString(raw, "name") ?? id,
    available: getBool(raw, "available") === true,
    official: getBool(raw, "official") !== false,
    stale: getBool(raw, "stale") === true,
    fetchedAt: getNumber(raw, "fetchedAt") ?? null,
    balanceAmount: getNumber(raw, "balanceAmount") ?? null,
    balanceCurrency: getString(raw, "balanceCurrency") ?? null,
    errorCode: getString(raw, "errorCode") ?? null,
    windows,
  };
}

function parseMeter(raw: unknown): GoMeter | null {
  const percent = getNumber(raw, "percent");
  const resetsAt = getNumber(raw, "resetsAt");
  return percent === undefined || resetsAt === undefined ? null : { percent, resetsAt };
}

function parseGo(json: unknown, now: number): QuotaProviderView | null {
  const go = getProp(getProp(json, "data"), "go");
  const rolling = parseMeter(getProp(go, "rolling"));
  const weekly = parseMeter(getProp(go, "weekly"));
  const monthly = parseMeter(getProp(go, "monthly"));
  return rolling && weekly && monthly ? goProvider(rolling, weekly, monthly, now) : null;
}

function parseStatus(json: unknown): QuotaState {
  const payload = unwrapRpc(json);
  const providers: QuotaProviderView[] = [];
  for (const item of getArray(payload, "providers") ?? []) {
    const provider = parseProvider(item);
    if (provider) providers.push(provider);
  }
  return {
    configured: getBool(payload, "configured") === true,
    refreshing: getBool(payload, "refreshing") === true,
    error: getString(payload, "error") ?? null,
    readAt: getNumber(payload, "readAt") ?? null,
    providers,
  };
}

export function createQuotaController(Server: ServerService, fire: () => void): QuotaController {
  let state: QuotaState = { configured: false, refreshing: false, error: null, readAt: null, providers: [] };
  let go: QuotaProviderView | null = null;
  let goAskedAt = 0;
  let timer: TaskHandle | null = null;
  let loading = false;
  let forcePending = false;
  let disposed = false;

  function schedule(seconds: number): void {
    if (disposed) return;
    if (timer) timer.cancel();
    timer = task.delay(seconds, () => {
      timer = null;
      refresh(false);
    });
  }

  /** No allowance means signed out of OpenCode or no Go plan: nothing to show, not an error. */
  async function refreshGo(force: boolean): Promise<void> {
    const now = Date.now();
    if (!force && now - goAskedAt < GO_MAX_AGE_MS) return;
    goAskedAt = now;
    const res = await Server.RequestAsync<unknown>("GET", "/api/experimental/usage/limits");
    if (res.ok) go = parseGo(res.json, now);
    else if (go) go = { ...go, stale: true };
  }

  function refresh(force: boolean): void {
    if (disposed) return;
    if (loading) {
      forcePending = forcePending || force;
      return;
    }
    loading = true;
    if (force) {
      state = { ...state, refreshing: true };
      fire();
    }
    task.spawn(async () => {
      let wait = POLL_SECONDS;
      try {
        const res = await Server.RpcAsync<unknown>("projects", "getQuotaStatus", { force });
        if (res.ok) {
          state = parseStatus(res.json);
          if (!state.configured && !go) wait = UNCONFIGURED_POLL_SECONDS;
          else if (state.refreshing) wait = REFRESHING_POLL_SECONDS;
        } else {
          state = { ...state, refreshing: false };
        }
      } catch {
        state = { ...state, refreshing: false };
      } finally {
        loading = false;
      }
      try {
        await refreshGo(force);
      } catch {
        if (go) go = { ...go, stale: true };
      }
      if (disposed) return;
      fire();
      if (forcePending) {
        forcePending = false;
        refresh(true);
      } else {
        schedule(wait);
      }
    });
  }

  return {
    state: () => (go ? { ...state, configured: true, providers: [...state.providers, go] } : state),
    refresh,
    dispose: () => {
      disposed = true;
      if (timer) timer.cancel();
      timer = null;
    },
  };
}
