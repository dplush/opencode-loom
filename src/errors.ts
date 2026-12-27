import { prop, readNumber, readString } from "./server-helpers.ts";
import { redactSensitiveText } from "./security.ts";

/**
 * Error classification shared by the event handler, the retry hook and the
 * startup reconciliation. It turns the host's structured session error
 * (SessionStructuredError / SessionError.Error) into a coarse, action-oriented
 * kind plus a Spanish, redacted, truncated summary suitable for a
 * `waitingReason`, a subtitle and a Coordinator notice.
 */

export type ProviderErrorKind =
  | "free_limit"
  | "rate_limit"
  | "quota"
  | "budget"
  | "payment"
  | "auth"
  | "other";

export interface ProviderErrorInfo {
  readonly kind: ProviderErrorKind;
  readonly status?: number;
  readonly summary: string;
}

const SUMMARY_MAX_CHARS = 200;
const RAW_MAX_CHARS = 160;

const KIND_LABELS: Readonly<Record<ProviderErrorKind, string>> = {
  free_limit: "Límite de uso gratuito del modelo agotado: cambia de modelo",
  rate_limit: "Límite de peticiones del proveedor (429): espera o cambia de modelo",
  quota: "Cuota del modelo agotada: cambia de modelo",
  budget: "Presupuesto de la cuenta agotado",
  payment: "Sin saldo en el proveedor (402): recarga créditos o cambia de modelo",
  auth: "Error de autenticación con el proveedor",
  other: "Error del proveedor",
};

function redactAndTruncate(raw: string): string {
  const redacted = redactSensitiveText(raw);
  const clipped = redacted.length > RAW_MAX_CHARS ? `${redacted.slice(0, RAW_MAX_CHARS)}…` : redacted;
  return clipped;
}

function buildSummary(kind: ProviderErrorKind, raw: string | undefined): string {
  const label = KIND_LABELS[kind];
  if (!raw) return label;
  const combined = `${label} — ${redactAndTruncate(raw)}`;
  return combined.length > SUMMARY_MAX_CHARS ? `${combined.slice(0, SUMMARY_MAX_CHARS)}…` : combined;
}

export function classifyProviderError(error: unknown): ProviderErrorInfo {
  const type = (readString(error, "type") ?? "").toLowerCase();
  const status = readNumber(error, "status");
  const message = readString(error, "message") ?? "";
  const body = readString(prop(error, "response"), "body") ?? "";
  const haystack = `${type}\n${message}\n${body}`.toLowerCase();

  let kind: ProviderErrorKind = "other";

  if (type.includes("free-limit") || type.includes("free_limit") || type.includes("freeusage")) {
    kind = "free_limit";
  } else if (type.includes("rate-limit") || type.includes("rate_limit")) {
    kind = "rate_limit";
  } else if (type.includes("quota")) {
    kind = "quota";
  } else if (type.includes("budget")) {
    kind = "budget";
  } else if (type.includes("go-limit") || type.includes("go-active") || type.includes("chatgpt")) {
    kind = "quota";
  } else if (type.includes("auth")) {
    kind = "auth";
  } else if (type.includes("payment")) {
    kind = "payment";
  } else if (status === 402) {
    kind = "payment";
  } else if (status === 429) {
    kind = "rate_limit";
  } else if (status === 401 || status === 403) {
    kind = "auth";
  } else if (/insufficient|payment required|payment_required/.test(haystack)) {
    kind = "payment";
  } else if (/free usage limit|free[-_ ]?limit|freeusage/.test(haystack)) {
    kind = "free_limit";
  } else if (/rate[-_ ]?limit|too many requests|\b429\b/.test(haystack)) {
    kind = "rate_limit";
  } else if (/\bbudget\b/.test(haystack)) {
    kind = "budget";
  } else if (/quota|cuota/.test(haystack)) {
    kind = "quota";
  }

  return {
    kind,
    ...(status !== undefined ? { status } : {}),
    summary: buildSummary(kind, message.trim() || body.trim() || undefined),
  };
}

/** Rate/quota/free/budget errors that the retry hook should own. */
export function isLimitErrorKind(kind: ProviderErrorKind): boolean {
  return kind === "rate_limit" || kind === "quota" || kind === "free_limit" || kind === "budget";
}

/** Errors where blindly escalating to a heavier tier wastes money/retries. */
export function isTierEscalationBlockingKind(kind: ProviderErrorKind): boolean {
  return isLimitErrorKind(kind) || kind === "payment" || kind === "auth";
}

/**
 * True when the error means the worker session no longer exists (as opposed to
 * a transient or provider error). Matches both the host's structured
 * `SessionNotFoundError` (`_tag`) and the plain `Error("SessionNotFoundError: …")`
 * that some adapters and test doubles throw.
 */
export function isSessionNotFoundError(error: unknown): boolean {
  if (prop(error, "_tag") === "SessionNotFoundError") return true;
  const message = readString(error, "message") ?? "";
  return /session(?: )?not(?: )?found/i.test(message);
}

/** Message raised when a paused project blocks a thread message. */
export const PROJECT_PAUSED_ERROR = "Proyecto pausado: reanuda el proyecto para enviar mensajes";

export function isProjectPausedError(error: unknown): boolean {
  return error instanceof Error && error.message === PROJECT_PAUSED_ERROR;
}
