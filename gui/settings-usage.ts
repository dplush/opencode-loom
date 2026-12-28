import ui from "@opencode/ui";
import { LABEL_MUTED, TEXT_FAINT, TEXT_HINT } from "./constants";
import { formatCost, formatTokens } from "./format";
import type {
  ProjectSnapshot,
  ProjectUsageState,
  ProjectUsageSummary,
  ProjectsApp,
} from "./types";

function shortenChartLabel(label: string, maxLen = 18): string {
  const trimmed = label.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

export function buildUsageChartData(
  usage: ProjectUsageSummary,
  snap: ProjectSnapshot,
): { labels: string[]; values: number[]; tierSummary: string } {
  const tierByThreadId = new Map<string, string>();
  for (const thread of snap.threads) {
    if (thread.tier) tierByThreadId.set(thread.id, thread.tier);
  }

  const labels: string[] = [];
  const values: number[] = [];
  const tokensByTier: Record<string, number> = { fast: 0, standard: 0, heavy: 0 };

  if (usage.coordinatorTokens > 0) {
    labels.push("Coordinador");
    values.push(Math.max(0, Math.round(usage.coordinatorTokens)));
  }

  const sortedThreads = [...usage.threads].sort((a, b) => b.totalTokens - a.totalTokens);
  for (const entry of sortedThreads) {
    const tier = tierByThreadId.get(entry.threadID);
    if (tier && (tier === "fast" || tier === "standard" || tier === "heavy")) {
      tokensByTier[tier] = (tokensByTier[tier] ?? 0) + Math.max(0, Math.round(entry.totalTokens));
    }
  }

  const topThreads = sortedThreads.slice(0, 10);
  for (const entry of topThreads) {
    const tier = tierByThreadId.get(entry.threadID);
    const shortName = shortenChartLabel(entry.title, tier ? 13 : 18);
    const tierTag = tier === "fast" ? "F" : tier === "standard" ? "S" : tier === "heavy" ? "H" : "";
    labels.push(tierTag ? `${shortName} (${tierTag})` : shortName);
    values.push(Math.max(0, Math.round(entry.totalTokens)));
  }

  const tierParts: string[] = [];
  if ((tokensByTier.fast ?? 0) > 0) tierParts.push(`fast: ${formatTokens(tokensByTier.fast ?? 0)}`);
  if ((tokensByTier.standard ?? 0) > 0) tierParts.push(`standard: ${formatTokens(tokensByTier.standard ?? 0)}`);
  if ((tokensByTier.heavy ?? 0) > 0) tierParts.push(`heavy: ${formatTokens(tokensByTier.heavy ?? 0)}`);

  return { labels, values, tierSummary: tierParts.join(" · ") };
}

export function renderSettingsUsageSection(
  view: View,
  app: ProjectsApp,
  snap: ProjectSnapshot,
  usageState: ProjectUsageState | null,
): UiNode {
  return ui.col({ w: "full", gap: 8 }, [
    ui.row({ w: "full", align: "center", justify: "between" }, [
      ui.text("Uso y coste", LABEL_MUTED),
      ui.iconButton({
        icon: "refresh",
        size: "small",
        variant: "ghost",
        label: "Actualizar uso y coste",
        help: "Actualizar estadísticas de uso",
        disabled: Boolean(usageState?.loading),
        onPress: view.Handler(() => app.loadProjectUsage(snap.project.id, true)),
      }),
    ]),
    ...(usageState?.loading && !usageState.loaded
      ? [
          ui.row({ w: "full", align: "center", gap: 8, py: 4 }, [
            ui.loader({ size: 12 }),
            ui.text("Calculando uso y coste...", TEXT_HINT),
          ]),
        ]
      : usageState?.error
        ? [ui.text(usageState.error, TEXT_HINT)]
        : usageState?.usage
          ? [
              ui.frame(
                {
                  direction: "col",
                  w: "full",
                  px: 10,
                  py: 8,
                  gap: 6,
                  radius: 6,
                  fill: "surface-1",
                  border: "border-weak",
                  borderWidth: 1,
                },
                [
                  ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
                    ui.col({ gap: 1 }, [
                      ui.text("Tokens totales", TEXT_FAINT),
                      ui.text(formatTokens(usageState.usage.totalTokens), {
                        size: 14,
                        weight: "semibold",
                        color: "text-strong",
                        tabular: true,
                      }),
                    ]),
                    ui.col({ align: "end", gap: 1 }, [
                      ui.text("Coste total", TEXT_FAINT),
                      ui.text(formatCost(usageState.usage.totalCost), {
                        size: 14,
                        weight: "semibold",
                        color: "text-strong",
                        tabular: true,
                      }),
                    ]),
                  ]),
                  ui.row({ w: "full", align: "center", gap: 10, wrap: true }, [
                    ui.text(`Entrada: ${formatTokens(usageState.usage.inputTokens)}`, TEXT_FAINT),
                    ui.text(`Salida: ${formatTokens(usageState.usage.outputTokens)}`, TEXT_FAINT),
                    ...(usageState.usage.reasoningTokens > 0
                      ? [
                          ui.text(
                            `Razonamiento: ${formatTokens(usageState.usage.reasoningTokens)}`,
                            TEXT_FAINT,
                          ),
                        ]
                      : []),
                    ...(usageState.usage.cacheReadTokens > 0
                      ? [
                          ui.text(
                            `Caché: ${formatTokens(usageState.usage.cacheReadTokens)}`,
                            TEXT_FAINT,
                          ),
                        ]
                      : []),
                  ]),
                ],
              ),
              ...(usageState.usage.coordinatorTokens > 0 || usageState.usage.coordinatorCost > 0
                ? [
                    ui.row(
                      {
                        w: "full",
                        px: 8,
                        py: 5,
                        radius: 5,
                        fill: "surface-1",
                        align: "center",
                        justify: "between",
                        gap: 8,
                      },
                      [
                        ui.text("Coordinador", {
                          size: 11,
                          weight: "medium",
                          color: "text-strong",
                          noWrap: true,
                        }),
                        ui.row({ align: "center", gap: 8, shrink: false }, [
                          ui.text(`${formatTokens(usageState.usage.coordinatorTokens)} tok`, {
                            size: 11,
                            color: "text-weaker",
                            tabular: true,
                            noWrap: true,
                          }),
                          ui.text(formatCost(usageState.usage.coordinatorCost), {
                            size: 11,
                            weight: "medium",
                            color: "text-strong",
                            tabular: true,
                            noWrap: true,
                          }),
                        ]),
                      ],
                    ),
                  ]
                : []),
              ...(usageState.usage.threads.length > 0
                ? [
                    (() => {
                      const chartData = buildUsageChartData(usageState.usage, snap);
                      return ui.frame(
                        {
                          direction: "col",
                          w: "full",
                          px: 10,
                          py: 8,
                          gap: 6,
                          radius: 6,
                          fill: "surface-1",
                          border: "border-weak",
                          borderWidth: 1,
                        },
                        [
                          ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
                            ui.text("Tokens por hilo", TEXT_FAINT),
                            ...(chartData.tierSummary
                              ? [ui.text(chartData.tierSummary, TEXT_FAINT)]
                              : []),
                          ]),
                          ui.chart({
                            key: "settings-usage-chart",
                            w: "full",
                            label: "Reparto de tokens por hilo",
                            kind: "bar",
                            labels: chartData.labels,
                            series: [
                              {
                                name: "Tokens",
                                values: chartData.values,
                                color: "accent",
                              },
                            ],
                            horizontal: true,
                            height: Math.min(220, Math.max(96, chartData.labels.length * 26 + 24)),
                          }),
                        ],
                      );
                    })(),
                    ui.col({ w: "full", gap: 4 }, [
                      ui.text("Desglose por hilo", TEXT_FAINT),
                      ...usageState.usage.threads.map((entry) =>
                        ui.row(
                          {
                            key: `usage-${entry.threadID}`,
                            w: "full",
                            px: 8,
                            py: 5,
                            radius: 5,
                            fill: "surface-1",
                            align: "center",
                            justify: "between",
                            gap: 8,
                          },
                          [
                            ui.text(entry.title, {
                              size: 11,
                              color: "text-base",
                              noWrap: true,
                              truncate: true,
                              grow: 1,
                              shrink: true,
                              minW: 0,
                            }),
                            ui.row({ align: "center", gap: 8, shrink: false }, [
                              ui.text(`${formatTokens(entry.totalTokens)} tok`, {
                                size: 11,
                                color: "text-weaker",
                                tabular: true,
                                noWrap: true,
                              }),
                              ui.text(formatCost(entry.cost), {
                                size: 11,
                                weight: "medium",
                                color: "text-strong",
                                tabular: true,
                                noWrap: true,
                              }),
                            ]),
                          ],
                        ),
                      ),
                    ]),
                  ]
                : [ui.text("Sin desglose por hilo disponible.", TEXT_FAINT)]),
            ]
          : [ui.text("Sin datos de uso registrados todavía.", TEXT_FAINT)]),
  ]);
}
