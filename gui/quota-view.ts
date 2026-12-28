import ui from "@opencode/ui";
import { LABEL_MUTED, TEXT_FAINT, TEXT_HINT } from "./constants";
import { renderEmptyState } from "./format";
import {
  balanceLevel,
  describeForecast,
  forecastWindow,
  formatBalance,
  formatLeft,
  formatSpan,
  ringWindows,
  windowTitle,
  worstLevel,
  type QuotaForecast,
  type QuotaLevel,
  type QuotaProviderView,
} from "./quota-model";
import type { QuotaController, QuotaState } from "./quota-state";

const RING_SIZE = 18;
const RING_RADII = [7.5, 4];
const RING_WIDTH = 2;
const NAMES_MIN_WIDTH = 900;

const LEVEL_COLOR: Record<QuotaLevel, SemanticToken> = {
  ok: "status-success",
  warn: "status-warning",
  danger: "status-danger",
};

const LEVEL_TONE: Record<QuotaLevel, "success" | "warning" | "danger"> = {
  ok: "success",
  warn: "warning",
  danger: "danger",
};

const ERROR_TEXT: Record<string, string> = {
  credential_expired: "La sesión ha caducado: ábrela de nuevo en su programa",
  missing_credential: "Falta la credencial",
  credential_unreadable: "No se pudo leer la credencial",
  cli_not_found: "No se encuentra su programa",
  rate_limited: "Demasiadas consultas: se reintenta más tarde",
};

export interface QuotaUiDeps {
  readonly controller: QuotaController;
  readonly signal: { Version(): number };
  readonly Sessions: SessionsService;
  readonly Layout: LayoutService;
  readonly Dialog: DialogService;
}

function ringShapes(forecasts: readonly QuotaForecast[]): CanvasOp[] {
  const center = [RING_SIZE / 2, RING_SIZE / 2];
  const shapes: CanvasOp[] = [];
  forecasts.forEach((forecast, index) => {
    const radius = RING_RADII[index];
    if (radius === undefined) return;
    const color = LEVEL_COLOR[forecast.level];
    shapes.push({ kind: "circle", center, radius, stroke: "surface-4", strokeWidth: RING_WIDTH });
    if (forecast.left >= 99.5) {
      shapes.push({ kind: "circle", center, radius, stroke: color, strokeWidth: RING_WIDTH });
    } else if (forecast.left > 0) {
      const startAngle = -Math.PI / 2;
      shapes.push({
        kind: "arc",
        center,
        radius,
        startAngle,
        endAngle: startAngle + (Math.PI * 2 * forecast.left) / 100,
        stroke: color,
        strokeWidth: RING_WIDTH,
        cap: "round",
      });
    }
  });
  return shapes;
}

function renderDial(provider: QuotaProviderView, now: number, showName: boolean): UiNode {
  const rings = ringWindows(provider);
  const forecasts = rings.map((window) => forecastWindow(window, now, provider.fetchedAt));
  const parts: string[] = rings.map((window, index) => {
    const forecast = forecasts[index];
    return forecast
      ? `${windowTitle(provider, window)}: queda ${formatLeft(forecast.left)}. ${describeForecast(forecast, now)}`
      : "";
  });
  let text = "—";
  let level: QuotaLevel = "ok";
  if (forecasts.length > 0) {
    text = formatLeft(Math.min(...forecasts.map((forecast) => forecast.left)));
    level = worstLevel(forecasts.map((forecast) => forecast.level));
  } else if (provider.balanceAmount !== null) {
    text = formatBalance(provider.balanceAmount, provider.balanceCurrency);
    level = balanceLevel(provider.balanceAmount);
    parts.push(`Saldo: ${text}`);
  } else {
    parts.push("sin datos");
  }
  const help = `${provider.name}\n${parts.join("\n")}`;

  return ui.row({ key: `quota-dial-${provider.id}`, align: "center", gap: 4, shrink: false, help, label: help }, [
    ...(showName ? [ui.text(provider.name, { size: 11, color: "text-faint", noWrap: true })] : []),
    ...(forecasts.length > 0
      ? [ui.canvas({ w: RING_SIZE, h: RING_SIZE, shrink: false, shapes: ringShapes(forecasts) })]
      : []),
    ui.text(text, {
      size: 11,
      weight: "medium",
      color: level === "ok" ? "text-muted" : LEVEL_COLOR[level],
      noWrap: true,
      tabular: true,
    }),
  ]);
}

function renderProviderCard(provider: QuotaProviderView, now: number): UiNode {
  const notes: string[] = [];
  if (!provider.available) {
    notes.push(ERROR_TEXT[provider.errorCode ?? ""] ?? "No se ha podido leer");
  }
  if (provider.stale && provider.fetchedAt !== null) notes.push(`Dato de hace ${formatSpan(now - provider.fetchedAt)}`);
  if (!provider.official) notes.push("Fuente no oficial");

  return ui.frame(
    {
      key: `quota-card-${provider.id}`,
      direction: "col",
      w: "full",
      px: 12,
      py: 10,
      gap: 10,
      radius: 8,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
    },
    [
      ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.text(provider.name, { size: 13, weight: "medium", color: "text-strong" }),
        ...(provider.balanceAmount !== null
          ? [
              ui.text(formatBalance(provider.balanceAmount, provider.balanceCurrency), {
                size: 13,
                weight: "medium",
                tabular: true,
                color: LEVEL_COLOR[balanceLevel(provider.balanceAmount)],
              }),
            ]
          : []),
      ]),
      ...provider.windows.map((window) => {
        const forecast = forecastWindow(window, now, provider.fetchedAt);
        return ui.col({ key: `quota-${provider.id}-${window.id}`, w: "full", gap: 4 }, [
          ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
            ui.text(windowTitle(provider, window), { size: 12, color: "text-base" }),
            ui.text(`Queda ${formatLeft(forecast.left)}`, {
              size: 12,
              tabular: true,
              noWrap: true,
              color: forecast.level === "ok" ? "text-muted" : LEVEL_COLOR[forecast.level],
            }),
          ]),
          ui.progressBar({ w: "full", height: 5, value: forecast.left, tone: LEVEL_TONE[forecast.level] }),
          ui.text(describeForecast(forecast, now), { ...TEXT_HINT, wrap: true }),
        ]);
      }),
      ...(notes.length > 0 ? [ui.text(notes.join(" · "), { ...TEXT_FAINT, wrap: true })] : []),
    ],
  );
}

function quotaKey(state: QuotaState, version: number): string {
  return `${version}:${state.refreshing ? 1 : 0}:${state.readAt ?? 0}`;
}

function renderQuotaBody(view: View, deps: QuotaUiDeps): UiNode {
  const state = deps.controller.state();
  const now = Date.now();
  if (!state.configured) {
    return renderEmptyState({
      icon: "window-analytics",
      title: "Medidor sin configurar",
      body: "Crea ~/.config/opencode/loom-quota.json con el comando que lee tus cuotas. El README explica el formato.",
      actionLabel: "Comprobar de nuevo",
      actionIcon: "refresh",
      onAction: view.Handler(() => deps.controller.refresh(true)),
    });
  }
  const status = state.refreshing
    ? "Actualizando..."
    : (state.error ?? (state.readAt === null ? "Sin datos" : `Leído hace ${formatSpan(now - state.readAt)}`));
  return ui.col({ w: "full", gap: 10 }, [
    ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
      ui.text(status, LABEL_MUTED),
      ui.iconButton({
        icon: "refresh",
        size: "small",
        variant: "ghost",
        label: "Actualizar cuotas",
        help: "Actualizar cuotas",
        disabled: state.refreshing,
        onPress: view.Handler(() => deps.controller.refresh(true)),
      }),
    ]),
    ...state.providers.map((provider) => renderProviderCard(provider, now)),
    ui.text("Rojo: a este ritmo se agota antes de reiniciarse.", { ...TEXT_HINT, wrap: true }),
  ]);
}

export function registerQuotaUi(ctx: WindowContext, deps: QuotaUiDeps): void {
  const { controller, signal, Sessions, Layout, Dialog } = deps;

  // Panels belong to a session, so Home shows the same content in a dialog.
  const openQuota = (): void => {
    if (Sessions.Routed()) Layout.TogglePanel("quota");
    else Dialog.Open("quota");
  };

  ctx.AddSlot({
    id: "quota-rings",
    at: "titlebar.end",
    order: 5,
    render: (view, props) => {
      const version = signal.Version();
      const state = controller.state();
      if (!state.configured || state.providers.length === 0) return null;
      const showName = props.width === undefined || props.width >= NAMES_MIN_WIDTH;
      return view.Memo("quota-rings", `${quotaKey(state, version)}:${showName ? 1 : 0}`, () => {
        const now = Date.now();
        return ui.row(
          {
            align: "center",
            gap: 10,
            px: 8,
            py: 2,
            radius: 6,
            shrink: false,
            hover: "surface-hover",
            press: "surface-press",
            cursor: "pointer",
            label: "Abrir cuotas",
            onPress: view.Handler(openQuota),
          },
          state.providers.map((provider) => renderDial(provider, now, showName)),
        );
      });
    },
  });

  ctx.AddPanel({
    id: "quota",
    title: "Cuotas",
    description: "Lo que queda en cada suscripción y cuándo se reinicia",
    icon: "window-analytics",
    width: 380,
    enabled: true,
    render: (view) => {
      const version = signal.Version();
      return view.Memo("quota-panel", quotaKey(controller.state(), version), () =>
        ui.col({ w: "full", h: "full", scrollY: true, px: 12, py: 12 }, [renderQuotaBody(view, deps)]),
      );
    },
  });

  ctx.AddDialog({
    id: "quota",
    title: "Cuotas",
    render: (view) => {
      const version = signal.Version();
      return view.Memo("quota-dialog", quotaKey(controller.state(), version), () =>
        ui.col({ w: "full" }, [
          ui.dialogHeader({ title: "Cuotas" }),
          ui.col({ w: "full", px: 16, pb: 16 }, [renderQuotaBody(view, deps)]),
        ]),
      );
    },
  });

  ctx.AddCommand({ id: "quota", title: "Loom: Ver cuotas", run: openQuota });
}
