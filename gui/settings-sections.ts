import ui from "@opencode/ui";
import type { CrossProjectPermissionLists } from "./settings-verify-state";

export interface VerifyPendingSectionOptions {
  readonly command: string;
  readonly busy: boolean;
  readonly onConfirm: () => void;
}

export function renderVerifyPendingSection(
  view: View,
  options: VerifyPendingSectionOptions,
): UiNode {
  return ui.frame(
    {
      key: "settings-verify-pending",
      direction: "col",
      w: "full",
      px: 10,
      py: 8,
      gap: 6,
      radius: 6,
      fill: "status-warning-bg",
    },
    [
      ui.row({ w: "full", align: "center", gap: 6 }, [
        ui.icon("info", { size: 12, color: "status-warning", shrink: false }),
        ui.text(
          "Pendiente de confirmación — no se ejecutará automáticamente hasta que lo confirmes.",
          {
            size: 11,
            color: "status-warning",
            wrap: true,
            grow: 1,
            shrink: true,
          },
        ),
      ]),
      ui.text(`Comando guardado: ${options.command}`, {
        size: 11,
        color: "text-strong",
        mono: true,
        wrap: true,
        selectable: true,
      }),
      ui.row({ w: "full", justify: "end" }, [
        ui.button({
          text: options.busy ? "Confirmando..." : "Confirmar comando",
          icon: "check",
          size: "small",
          variant: "primary",
          disabled: options.busy,
          loading: options.busy,
          onPress: view.Handler(options.onConfirm),
        }),
      ]),
    ],
  );
}

export interface CrossProjectPermissionsSectionOptions {
  readonly permissions: CrossProjectPermissionLists;
  readonly count: number;
  readonly busy: boolean;
  readonly onRevoke: () => void;
}

export function renderCrossProjectPermissionsSection(
  view: View,
  options: CrossProjectPermissionsSectionOptions,
): UiNode {
  const permissions = options.permissions;
  return ui.frame(
    {
      key: "settings-cross-permissions",
      direction: "col",
      w: "full",
      px: 10,
      py: 8,
      gap: 6,
      radius: 6,
      fill: "status-warning-bg",
    },
    [
      ui.row({ w: "full", align: "center", gap: 6 }, [
        ui.icon("info", { size: 12, color: "status-warning", shrink: false }),
        ui.text(
          `Permisos concedidos a otros proyectos: ${options.count} (${permissions.read.length} lectura, ${permissions.manage.length} gestión).`,
          {
            size: 11,
            color: "status-warning",
            wrap: true,
            grow: 1,
            shrink: true,
          },
        ),
      ]),
      ...(permissions.read.length > 0
        ? [
            ui.text(`Lectura: ${permissions.read.join(", ")}`, {
              size: 11,
              color: "text-strong",
              mono: true,
              wrap: true,
              selectable: true,
            }),
          ]
        : []),
      ...(permissions.manage.length > 0
        ? [
            ui.text(`Gestión: ${permissions.manage.join(", ")}`, {
              size: 11,
              color: "text-strong",
              mono: true,
              wrap: true,
              selectable: true,
            }),
          ]
        : []),
      ui.row({ w: "full", justify: "end" }, [
        ui.button({
          text: options.busy ? "Revocando..." : "Revocar permisos",
          icon: "trash",
          size: "small",
          variant: "outline",
          disabled: options.busy,
          loading: options.busy,
          onPress: view.Handler(options.onRevoke),
        }),
      ]),
    ],
  );
}
