/**
 * Pure rules of the quota meter: what is left, and where the current pace leads.
 * The pace forecast follows the idea of kidandcat's Minerva (MIT).
 */

export interface QuotaWindowView {
  id: string;
  label: string;
  minutes: number | null;
  usedPct: number;
  resetsAt: number | null;
}

export interface QuotaProviderView {
  id: string;
  name: string;
  available: boolean;
  official: boolean;
  stale: boolean;
  fetchedAt: number | null;
  balanceAmount: number | null;
  balanceCurrency: string | null;
  errorCode: string | null;
  windows: QuotaWindowView[];
}

export type QuotaLevel = "ok" | "warn" | "danger";

export interface QuotaForecast {
  readonly left: number;
  readonly level: QuotaLevel;
  /** When it runs out at this pace, only if that is before the reset. */
  readonly runsOutAt: number | null;
  /** Null once the reset time has passed: the next one is not known yet. */
  readonly resetsAt: number | null;
}

const MINUTE_MS = 60_000;
const DAY_MINUTES = 1440;
/** Before this share of the window has passed, a little use would read as a lot. */
const MIN_ELAPSED_SHARE = 0.1;

/** `measuredAt` is when `usedPct` was read: an old figure must not read as a slower pace. */
export function forecastWindow(window: QuotaWindowView, now: number, measuredAt: number | null = null): QuotaForecast {
  const hasReset = window.resetsAt !== null && window.resetsAt <= now;
  const used = hasReset ? 0 : Math.min(100, Math.max(0, window.usedPct));
  const resetsAt = hasReset ? null : window.resetsAt;
  const left = 100 - used;
  if (used >= 99.5) return { left, level: "danger", runsOutAt: null, resetsAt };

  const byUse: QuotaLevel = used >= 90 ? "danger" : used >= 75 ? "warn" : "ok";
  if (resetsAt === null || window.minutes === null) return { left, level: byUse, runsOutAt: null, resetsAt };
  const length = window.minutes * MINUTE_MS;
  const start = resetsAt - length;
  const elapsed = Math.min(now, measuredAt ?? now) - start;
  if (used === 0 || elapsed / length < MIN_ELAPSED_SHARE) {
    return { left, level: byUse, runsOutAt: null, resetsAt };
  }
  const runsOutAt = start + (elapsed * 100) / used;
  if (runsOutAt < resetsAt) return { left, level: "danger", runsOutAt, resetsAt };
  const projected = (used * length) / elapsed;
  return { left, level: projected > 85 ? "warn" : "ok", runsOutAt: null, resetsAt };
}

/** The two rings: the first short window outside and the first long one inside. */
export function ringWindows(provider: QuotaProviderView): QuotaWindowView[] {
  const known = provider.windows.filter((window) => window.minutes !== null);
  const short = known.find((window) => (window.minutes ?? 0) <= DAY_MINUTES);
  const long = known.find((window) => (window.minutes ?? 0) > DAY_MINUTES);
  return [short, long].filter((window): window is QuotaWindowView => window !== undefined);
}

export interface GoMeter {
  readonly percent: number;
  readonly resetsAt: number;
}

/** The OpenCode Go allowance, which the host reads with the user's own OpenCode sign-in. */
export function goProvider(
  rolling: GoMeter,
  weekly: GoMeter,
  monthly: GoMeter,
  fetchedAt: number,
): QuotaProviderView {
  const window = (id: string, minutes: number, meter: GoMeter): QuotaWindowView => ({
    id,
    label: id,
    minutes,
    usedPct: meter.percent,
    resetsAt: meter.resetsAt,
  });
  const week = window("weekly", 10_080, weekly);
  const month = window("monthly", 43_200, monthly);
  return {
    id: "opencode-go",
    name: "OpenCode Go",
    available: true,
    official: true,
    stale: false,
    fetchedAt,
    balanceAmount: null,
    balanceCurrency: null,
    errorCode: null,
    // The inner ring shows the first long window, so the tighter of the two goes first.
    windows: [window("5h", 300, rolling), ...(monthly.percent > weekly.percent ? [month, week] : [week, month])],
  };
}

export function balanceLevel(amount: number): QuotaLevel {
  if (amount < 0.5) return "danger";
  return amount < 2 ? "warn" : "ok";
}

const LEVEL_ORDER: Record<QuotaLevel, number> = { ok: 0, warn: 1, danger: 2 };

export function worstLevel(levels: readonly QuotaLevel[]): QuotaLevel {
  return levels.reduce<QuotaLevel>((worst, level) => (LEVEL_ORDER[level] > LEVEL_ORDER[worst] ? level : worst), "ok");
}

export function formatBalance(amount: number, currency: string | null): string {
  const text = amount.toFixed(2).replace(".", ",");
  return `${text} ${currency === "USD" || currency === null ? "$" : currency}`;
}

/** Rounds down, so a quota never looks fuller than it is. */
export function formatLeft(left: number): string {
  return left > 0 && left < 1 ? "<1 %" : `${Math.floor(left)} %`;
}

export function windowLengthLabel(minutes: number | null): string {
  if (minutes === null) return "";
  if (minutes === 10_080) return "Semanal";
  if (minutes === 43_200) return "Mensual";
  if (minutes === DAY_MINUTES) return "Diario";
  return minutes % DAY_MINUTES === 0 ? `${minutes / DAY_MINUTES} días` : `${Math.round(minutes / 60)} horas`;
}

/** `Claude Fable 7d` of Claude reads `Fable · Semanal`. */
export function windowTitle(provider: QuotaProviderView, window: QuotaWindowView): string {
  let group = window.label.replace(/\s*(\d+[hd]|weekly|daily|monthly)\s*$/i, "").trim();
  if (group === provider.name) group = "";
  else if (group.startsWith(`${provider.name} `)) group = group.slice(provider.name.length + 1);
  const length = windowLengthLabel(window.minutes);
  if (!length) return window.label;
  return group ? `${group} · ${length}` : length;
}

export function formatSpan(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE_MS));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} d` : `${days} d ${hours % 24} h`;
}

const WEEKDAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

/** `21:50`, or `viernes 17:00` on another day. */
export function formatClock(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const sameDay = date.getDate() === today.getDate() && at - now < 24 * 60 * MINUTE_MS;
  return sameDay ? clock : `${WEEKDAYS[date.getDay()] ?? ""} ${clock}`;
}

export function describeForecast(forecast: QuotaForecast, now: number): string {
  const { resetsAt, runsOutAt } = forecast;
  if (resetsAt === null) return "Sin reinicio pendiente";
  const reset = `Se reinicia ${formatClock(resetsAt, now)} (en ${formatSpan(resetsAt - now)})`;
  if (runsOutAt === null) return reset;
  return runsOutAt <= now + MINUTE_MS
    ? `${reset}. Está a punto de agotarse`
    : `${reset}. A este ritmo se agota ${formatClock(runsOutAt, now)}`;
}
