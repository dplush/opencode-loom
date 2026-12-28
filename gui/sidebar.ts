import ui from "@opencode/ui";
import { PROJECT_COLOR_CHOICES, PROJECT_ICON_CHOICES, getProjectFolderColor } from "./constants";
import type { ProjectsApp } from "./types";

export function resolveProjectIcon(icon: string | undefined): BuiltinIconName {
  const trimmed = icon?.trim();
  if (trimmed) {
    for (const choice of PROJECT_ICON_CHOICES) {
      if (choice.icon === trimmed) return choice.icon;
    }
  }
  return "folder";
}

export function resolveProjectColor(color: string | undefined, name: string): SemanticToken {
  const trimmed = color?.trim();
  if (trimmed) {
    for (const choice of PROJECT_COLOR_CHOICES) {
      if (choice.color === trimmed) return choice.color;
    }
  }
  return getProjectFolderColor(name);
}

export function renderProjectAppearancePicker(
  view: View,
  opts: {
    keyPrefix: string;
    selectedIcon: string;
    selectedColor: string;
    projectName: string;
    onSelectIcon: (icon: BuiltinIconName) => void;
    onSelectColor: (color: SemanticToken) => void;
  },
): UiNode {
  const previewIcon = resolveProjectIcon(opts.selectedIcon);
  const previewColor = resolveProjectColor(opts.selectedColor, opts.projectName || "proyecto");

  return ui.col({ w: "full", gap: 6 }, [
    ui.row({ w: "full", align: "center", justify: "between", gap: 8, wrap: true }, [
      ui.row({ align: "center", gap: 6 }, [
        ui.icon(previewIcon, { size: 14, color: previewColor, shrink: false }),
        ui.text("Icono y color", { size: 12, weight: "medium", color: "text-strong" }),
      ]),
      ui.row({ align: "center", gap: 5, shrink: false }, [
        ...PROJECT_COLOR_CHOICES.map((choice) => {
          const isSelected = opts.selectedColor === choice.color;
          return ui.box({
            key: `${opts.keyPrefix}-color-${choice.color}`,
            w: 16,
            h: 16,
            radius: 8,
            fill: choice.color,
            border: isSelected ? "border-focus" : "border-weak",
            borderWidth: isSelected ? 2 : 1,
            cursor: "pointer",
            help: choice.label,
            label: `Color ${choice.label}`,
            onPress: view.Handler(() => opts.onSelectColor(choice.color)),
          });
        }),
      ]),
    ]),
    ui.row({ w: "full", align: "center", gap: 3, wrap: true }, [
      ...PROJECT_ICON_CHOICES.map((choice) => {
        const isSelected = previewIcon === choice.icon;
        return ui.iconButton({
          key: `${opts.keyPrefix}-icon-${choice.icon}`,
          icon: choice.icon,
          size: "small",
          variant: isSelected ? "primary" : "ghost",
          label: choice.label,
          help: choice.label,
          onPress: view.Handler(() => opts.onSelectIcon(choice.icon)),
        });
      }),
    ]),
  ]);
}

export function registerProjectHeaderSlot(ctx: WindowContext, app: ProjectsApp): void {
  const { Layout, Tabs } = app.services;

  ctx.AddSlot({
    id: "project-header",
    at: "session.header",
    order: 10,
    render: (view, props) => {
      void app.getSidebarVersion?.();
      if (!props.sessionId) return null;
      const snap = app.snapshotsBySession.get(props.sessionId);
      if (!snap) return null;
      const isWorker = props.sessionId !== snap.project.coordinatorSessionID;
      const folderIcon = resolveProjectIcon(snap.project.icon);
      const folderColor = resolveProjectColor(snap.project.color, snap.project.name);

      return view.Memo(
        "project-header",
        `${props.sessionId}:${props.compact ? 1 : 0}:${folderIcon}:${folderColor}:${snap.project.name}:${snap.project.paused ? 1 : 0}`,
        () =>
          ui.row({ align: "center", gap: 4, shrink: false }, [
            ui.row(
              {
                align: "center",
                gap: 6,
                px: 6,
                py: 3,
                radius: 5,
                hover: "surface-hover",
                cursor: "pointer",
                help: "Abrir panel de hilos del proyecto",
                onPress: view.Handler(() => Layout.TogglePanel("overview")),
              },
              [
                ui.icon(folderIcon, { size: 13, color: folderColor }),
                ui.text(snap.project.name, {
                  size: 12,
                  weight: "medium",
                  color: "text-chrome",
                  noWrap: true,
                  truncate: true,
                  maxW: props.compact ? 120 : 200,
                }),
                ...(snap.project.paused
                  ? [ui.badge({ text: "Pausado", variant: "subtle" })]
                  : []),
              ],
            ),
            ui.iconButton({
              icon: "settings-gear",
              size: "small",
              variant: "ghost",
              label: "Ajustes",
              help: "Ajustes del proyecto",
              onPress: view.Handler(() => app.openProjectSettings(snap)),
            }),
            ...(isWorker
              ? [
                  ui.button({
                    text: "← Coordinador",
                    size: "small",
                    variant: "ghost-muted",
                    help: "Volver al chat del coordinador",
                    onPress: view.Handler(() => {
                      Tabs.Open({ sessionId: snap.project.coordinatorSessionID, focus: true });
                      Layout.OpenPanel("overview");
                    }),
                  }),
                ]
              : []),
          ]),
      );
    },
  });
}
