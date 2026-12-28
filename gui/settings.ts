import ui from "@opencode/ui";
import { LABEL_FIELD, LABEL_MUTED, TEXT_FAINT, TEXT_HINT } from "./constants";
import { parseModelTiers } from "./format";
import {
  formatInstructionsCounter,
  isInstructionsOverLimit,
} from "./input-limits";
import { formatModelRef } from "./parsers-common";
import { parseVerifyCommandPendingConfirmation } from "./parsers-projects";
import { isSettingsDraftDirty } from "./settings-dirty";
import { renderSettingsUsageSection } from "./settings-usage";
import { renderProjectAppearancePicker } from "./sidebar";
import type {
  ProjectNotificationSetting,
  ProjectSettingFieldPatch,
  ProjectSnapshot,
  ProjectsApp,
} from "./types";

export interface ProjectSettingsOptions {
  maxConcurrentEditor?: Editor;
  verifyCommandEditor?: Editor;
  getAutoFixCi?: () => boolean;
  setAutoFixCi?: (value: boolean) => void;
  getAutoEscalateTier?: () => boolean;
  setAutoEscalateTier?: (value: boolean) => void;
  getAutoContinueAfterLimit?: () => boolean;
  setAutoContinueAfterLimit?: (value: boolean) => void;
  getNotifications?: () => ProjectNotificationSetting;
  setNotifications?: (value: ProjectNotificationSetting) => void;
  getThreadStartMode?: () => "auto" | "propose";
  setThreadStartMode?: (value: "auto" | "propose") => void;
  getProjectIcon?: () => string;
  setProjectIcon?: (value: string) => void;
  getProjectColor?: () => string;
  setProjectColor?: (value: string) => void;
}

export function registerProjectSettingsDialog(
  ctx: WindowContext,
  app: ProjectsApp,
  options?: ProjectSettingsOptions,
): void {
  const { Dialog } = app.services;
  const maxConcurrentEditor = options?.maxConcurrentEditor;
  const verifyCommandEditor = options?.verifyCommandEditor;
  const getAutoFixCi = options?.getAutoFixCi;
  const getAutoEscalateTier = options?.getAutoEscalateTier;
  const getAutoContinueAfterLimit = options?.getAutoContinueAfterLimit;
  const getNotifications = options?.getNotifications;
  const getThreadStartMode = options?.getThreadStartMode;
  const getProjectIcon = options?.getProjectIcon;
  const getProjectColor = options?.getProjectColor;
  void options?.setProjectIcon;
  void options?.setProjectColor;
  void options?.setNotifications;
  void options?.setThreadStartMode;
  void options?.setAutoFixCi;
  void options?.setAutoEscalateTier;
  void options?.setAutoContinueAfterLimit;
  const {
    settingsNameEditor,
    settingsGoalEditor,
    settingsInstructionsEditor,
    settingsCoordinatorModelEditor,
    settingsThreadModelEditor,
    settingsTierFastEditor,
    settingsTierStandardEditor,
    settingsTierHeavyEditor,
    memoryKeyEditor,
    memoryContentEditor,
  } = app.editors;

  ctx.AddDialog({
    id: "project-settings",
    title: "Ajustes del proyecto",
    size: "large",
    render: (view) => {
      const settingsProjectId = app.getSettingsProjectId();
      const usageState = settingsProjectId
        ? app.getProjectUsageState(settingsProjectId)
        : null;
      const usageKey = usageState
        ? `${usageState.loading}:${usageState.loaded}:${usageState.error ?? ""}:${usageState.usage?.totalTokens ?? 0}:${usageState.usage?.totalCost ?? 0}:${usageState.usage?.threads.length ?? 0}`
        : "none";
      const snapForMemo = settingsProjectId
        ? app.snapshotsByProject.get(settingsProjectId)
        : undefined;
      const verifyPendingMemo = snapForMemo
        ? parseVerifyCommandPendingConfirmation(snapForMemo.project)
        : false;
      const confirmingVerifyMemo = settingsProjectId
        ? Boolean(app.isConfirmingVerifyCommand?.(settingsProjectId))
        : false;
      const maxConcurrentVer = maxConcurrentEditor ? maxConcurrentEditor.Version() : 0;
      const verifyCommandVer = verifyCommandEditor ? verifyCommandEditor.Version() : 0;
      const autoFixCi = getAutoFixCi ? getAutoFixCi() : false;
      const autoEscalateTier = getAutoEscalateTier ? getAutoEscalateTier() : false;
      const autoContinueAfterLimit = getAutoContinueAfterLimit ? getAutoContinueAfterLimit() : true;
      const notifications: ProjectNotificationSetting = getNotifications ? getNotifications() : "important";
      const settingsThreadStartMode: "auto" | "propose" = getThreadStartMode ? getThreadStartMode() : "auto";
      const settingsIcon = getProjectIcon ? getProjectIcon() : "folder";
      const settingsColor = getProjectColor ? getProjectColor() : "";

      return view.Memo(
        "project-settings-dialog",
        `${app.changed.Version()}:${settingsProjectId ?? ""}:${app.isSavingSettings()}:${app.isAddingMemory()}:${app.getMemoryBusyKey() ?? ""}:${app.getSettingsPinned()}:${app.getSettingsPaused()}:${app.getSettingsCrossProject()}:${app.getSettingsExternalAccess()}:${settingsThreadStartMode}:${autoFixCi}:${autoEscalateTier}:${autoContinueAfterLimit}:${notifications}:${settingsIcon}:${settingsColor}:${usageKey}:${verifyPendingMemo}:${confirmingVerifyMemo}:${settingsNameEditor.Version()}:${settingsGoalEditor.Version()}:${settingsInstructionsEditor.Version()}:${settingsCoordinatorModelEditor.Version()}:${settingsThreadModelEditor.Version()}:${settingsTierFastEditor.Version()}:${settingsTierStandardEditor.Version()}:${settingsTierHeavyEditor.Version()}:${maxConcurrentVer}:${verifyCommandVer}:${memoryKeyEditor.Version()}:${memoryContentEditor.Version()}`,
        () => {
          const snap = settingsProjectId
            ? app.snapshotsByProject.get(settingsProjectId)
            : undefined;
          if (!snap) {
            return ui.col({ w: "full", pad: 16, gap: 10 }, [
              ui.dialogHeader({ title: "Ajustes del proyecto" }),
              ui.text("No se encontró el proyecto activo.", TEXT_HINT),
              ui.row({ w: "full", justify: "end" }, [
                ui.button({
                  text: "Cerrar",
                  variant: "ghost",
                  onPress: view.Handler(() => Dialog.Close()),
                }),
              ]),
            ]);
          }

          const savingSettings = app.isSavingSettings();
          const addingMemory = app.isAddingMemory();
          const memoryBusyKey = app.getMemoryBusyKey();
          const settingsPinned = app.getSettingsPinned();
          const settingsPaused = app.getSettingsPaused();
          const settingsCrossProject = app.getSettingsCrossProject();
          const settingsExternalAccess = app.getSettingsExternalAccess();
          const applyPatch = (patch: ProjectSettingFieldPatch): void => {
            app.applyProjectSettingPatch?.(snap.project.id, patch);
          };

          const savedTiers = parseModelTiers(snap.project.modelTiers);
          const unsavedDraft = {
            name: settingsNameEditor.Text(),
            goal: settingsGoalEditor.Text(),
            instructions: settingsInstructionsEditor.Text(),
            coordinatorModel: settingsCoordinatorModelEditor.Text(),
            threadModel: settingsThreadModelEditor.Text(),
            tierFast: settingsTierFastEditor.Text(),
            tierStandard: settingsTierStandardEditor.Text(),
            tierHeavy: settingsTierHeavyEditor.Text(),
            maxConcurrent: maxConcurrentEditor ? maxConcurrentEditor.Text() : "0",
            verifyCommand: verifyCommandEditor ? verifyCommandEditor.Text() : "",
            threadStartMode: settingsThreadStartMode,
          };
          const savedDraft = {
            name: snap.project.name,
            goal: snap.project.goal,
            instructions: snap.project.instructions,
            coordinatorModel: formatModelRef(snap.project.coordinatorModel),
            threadModel: formatModelRef(snap.project.threadModel),
            tierFast: savedTiers.fast ?? "",
            tierStandard: savedTiers.standard ?? "",
            tierHeavy: savedTiers.heavy ?? "",
            maxConcurrent:
              snap.project.maxConcurrentThreads !== undefined
                ? String(snap.project.maxConcurrentThreads)
                : "0",
            verifyCommand: snap.project.verifyCommand ?? "",
            threadStartMode: snap.project.threadStartMode ?? "auto",
          };
          const hasUnsavedChanges = isSettingsDraftDirty(unsavedDraft, savedDraft);
          const instructionsText = settingsInstructionsEditor.Text();
          const instructionsOverLimit = isInstructionsOverLimit(instructionsText);

          const canAddMemory =
            !addingMemory &&
            memoryKeyEditor.Text().trim().length > 0 &&
            memoryContentEditor.Text().trim().length > 0;

          return ui.col({ w: "full", h: "full" }, [
            // Fixed header
            ui.col({ w: "full", shrink: false }, [
              ui.dialogHeader({
                title: "Ajustes del proyecto",
                description: snap.project.directory,
                ...(snap.project.paused ? { badge: "Pausado" } : {}),
              }),
              ui.divider(),
            ]),

            // Scrollable settings body
            ui.col(
              {
                w: "full",
                grow: 1,
                shrink: true,
                minH: 0,
                scrollY: true,
                px: 16,
                py: 14,
                gap: 16,
              },
              [
                // General fields
                ui.col({ w: "full", gap: 10 }, [
                  ui.text("General", LABEL_MUTED),
                  ui.col({ w: "full", gap: 4 }, [
                    ui.text("Nombre", LABEL_FIELD),
                    ui.field({
                      key: "settings-name",
                      editor: settingsNameEditor,
                      placeholder: "Nombre del proyecto",
                    }),
                  ]),
                  ...(getProjectIcon && getProjectColor
                    ? [
                        renderProjectAppearancePicker(view, {
                          keyPrefix: "settings-project",
                          selectedIcon: settingsIcon,
                          selectedColor: settingsColor,
                          projectName: settingsNameEditor.Text().trim() || snap.project.name,
                          onSelectIcon: (icon) => applyPatch({ icon }),
                          onSelectColor: (color) =>
                            applyPatch({ color: settingsColor === color ? "" : color }),
                        }),
                      ]
                    : []),
                  ui.col({ w: "full", gap: 4 }, [
                    ui.text("Objetivo", LABEL_FIELD),
                    ui.field({
                      key: "settings-goal",
                      editor: settingsGoalEditor,
                      placeholder: "Objetivo principal del proyecto",
                    }),
                  ]),
                  ui.col({ w: "full", gap: 4 }, [
                    ui.text("Instrucciones permanentes", LABEL_FIELD),
                    ui.field({
                      key: "settings-instructions",
                      editor: settingsInstructionsEditor,
                      placeholder: "Convenciones, tests, política de worktrees...",
                      multiline: true,
                      minH: 76,
                      maxH: 150,
                    }),
                    ui.text(
                      instructionsOverLimit
                        ? `${formatInstructionsCounter(instructionsText)} · supera el máximo`
                        : formatInstructionsCounter(instructionsText),
                      {
                        size: 11,
                        color: instructionsOverLimit ? "status-danger" : "text-weaker",
                        tabular: true,
                      },
                    ),
                  ]),
                  ui.checkbox({
                    key: "settings-external-access",
                    text: "Permitir acceso desde otros proyectos",
                    description:
                      "Autoriza a coordinadores de otros proyectos a leer este proyecto y gestionar sus hilos. Si está desactivado, cada solicitud te pedirá aprobación.",
                    checked: settingsExternalAccess,
                    onChange: view.Handler((ev) => {
                      applyPatch({ allowExternalAccess: Boolean(ev.checked) });
                    }),
                  }),
                  ...(getThreadStartMode
                    ? [
                        ui.col({ w: "full", gap: 4 }, [
                          ui.text("Inicio de hilos", LABEL_FIELD),
                          ui.select({
                            key: "settings-thread-start-mode",
                            w: "full",
                            value: settingsThreadStartMode,
                            options: [
                              {
                                value: "auto",
                                label: "Automático — el coordinador lanza hilos directamente",
                              },
                              {
                                value: "propose",
                                label: "Proponer — el coordinador sugiere hilos para aprobarlos",
                              },
                            ],
                            onChange: view.Handler((ev) => {
                              if (ev.value === "auto" || ev.value === "propose") {
                                app.setSettingsThreadStartMode(ev.value);
                              }
                            }),
                          }),
                          ui.text(
                            "En modo «Proponer», el coordinador usa hilos sugeridos y tú los apruebas o descartas desde el panel.",
                            TEXT_FAINT,
                          ),
                        ]),
                      ]
                    : []),
                ]),

                ui.divider(),

                // Default models
                ui.col({ w: "full", gap: 10 }, [
                  ui.text("Modelos por defecto", LABEL_MUTED),
                  ui.col({ w: "full", gap: 4 }, [
                    ui.text("Modelo del Coordinador", LABEL_FIELD),
                    ui.field({
                      key: "settings-coord-model",
                      editor: settingsCoordinatorModelEditor,
                      placeholder: "google-ai-plan/gemini-4-neon#high",
                      mono: true,
                    }),
                  ]),
                  ui.col({ w: "full", gap: 4 }, [
                    ui.text("Modelo de los Hilos", LABEL_FIELD),
                    ui.field({
                      key: "settings-thread-model",
                      editor: settingsThreadModelEditor,
                      placeholder: "opencode/deepseek-v4.1-flash-free#high",
                      mono: true,
                    }),
                  ]),
                ]),

                ui.divider(),

                // Model tiers
                ui.col({ w: "full", gap: 10 }, [
                  ui.row({ w: "full", align: "center", justify: "between" }, [
                    ui.text("Tiers de modelo", LABEL_MUTED),
                    ui.text("fast · standard · heavy", TEXT_FAINT),
                  ]),
                  ui.col({ w: "full", gap: 4 }, [
                    ui.text("Fast (rápido)", LABEL_FIELD),
                    ui.field({
                      key: "settings-tier-fast",
                      editor: settingsTierFastEditor,
                      placeholder: "Ej. google-ai-plan/gemini-4-flash",
                      mono: true,
                    }),
                  ]),
                  ui.col({ w: "full", gap: 4 }, [
                    ui.text("Standard (equilibrado)", LABEL_FIELD),
                    ui.field({
                      key: "settings-tier-standard",
                      editor: settingsTierStandardEditor,
                      placeholder: "Ej. google-ai-plan/gemini-helium",
                      mono: true,
                    }),
                  ]),
                  ui.col({ w: "full", gap: 4 }, [
                    ui.text("Heavy (potente)", LABEL_FIELD),
                    ui.field({
                      key: "settings-tier-heavy",
                      editor: settingsTierHeavyEditor,
                      placeholder: "Ej. google-ai-plan/gemini-4-neon#high",
                      mono: true,
                    }),
                  ]),
                ]),

                ui.divider(),

                // Behavior toggles: Pinned, Paused & Cross-project messaging
                ui.settingsList({ title: "Comportamiento" }, [
                  ui.settingsRow(
                    {
                      id: "project-pinned",
                      title: "Fijar proyecto",
                      description: "Mantiene el proyecto destacado en la barra lateral.",
                    },
                    ui.switch({
                      checked: settingsPinned,
                      onChange: view.Handler((ev) => {
                        applyPatch({ pinned: Boolean(ev.checked) });
                      }),
                    }),
                  ),
                  ui.settingsRow(
                    {
                      id: "project-paused",
                      title: settingsPaused ? "Coordinador pausado" : "Pausar coordinador",
                      description:
                        "Se guarda al instante. Cuando está pausado, los reportes de los hilos no reactivan al coordinador automáticamente.",
                    },
                    ui.switch({
                      checked: settingsPaused,
                      onChange: view.Handler((ev) => {
                        applyPatch({ paused: Boolean(ev.checked) });
                      }),
                    }),
                  ),
                  ui.settingsRow(
                    {
                      id: "project-cross-messaging",
                      title: "Permitir mensajes entre proyectos",
                      description:
                        "Se guarda al instante. Autoriza al coordinador e hilos a comunicarse con otros proyectos conectados.",
                    },
                    ui.switch({
                      checked: settingsCrossProject,
                      onChange: view.Handler((ev) => {
                        applyPatch({ allowCrossProjectMessaging: Boolean(ev.checked) });
                      }),
                    }),
                  ),
                  ...(getAutoFixCi
                    ? [
                        ui.settingsRow(
                          {
                            id: "project-auto-fix-ci",
                            title: "Auto-fix CI fallido en PRs",
                            description:
                              "Se guarda al instante. Reenvía automáticamente los errores de CI al hilo cuando falla la comprobación de un PR.",
                          },
                          ui.switch({
                            checked: autoFixCi,
                            onChange: view.Handler((ev) => {
                              applyPatch({ autoFixCi: Boolean(ev.checked) });
                            }),
                          }),
                        ),
                      ]
                    : []),
                  ...(getAutoEscalateTier
                    ? [
                        ui.settingsRow(
                          {
                            id: "project-auto-escalate-tier",
                            title: "Auto-escalar tier si un hilo falla",
                            description:
                              "Se guarda al instante. Escala automáticamente el modelo del hilo (fast → standard → heavy) ante fallos repetidos.",
                          },
                          ui.switch({
                            checked: autoEscalateTier,
                            onChange: view.Handler((ev) => {
                              applyPatch({ autoEscalateTier: Boolean(ev.checked) });
                            }),
                          }),
                        ),
                      ]
                    : []),
                  ...(getAutoContinueAfterLimit
                    ? [
                        ui.settingsRow(
                          {
                            id: "project-auto-continue-limit",
                            title: "Continuar automáticamente cuando se resetee el límite de uso",
                            description:
                              "Se guarda al instante. Si está activo, los hilos esperan al reset del límite y se reanudan solos. Si se desactiva, quedan esperando tu mensaje.",
                          },
                          ui.switch({
                            checked: autoContinueAfterLimit,
                            onChange: view.Handler((ev) => {
                              applyPatch({ autoContinueAfterLimit: Boolean(ev.checked) });
                            }),
                          }),
                        ),
                      ]
                    : []),
                  ...(getNotifications
                    ? [
                        ui.settingsRow(
                          {
                            id: "project-notifications",
                            title: "Notificaciones",
                            description:
                              "Se guarda al instante. Avisos de escritorio y punto rojo del panel: importantes (el Coordinador publica, un hilo falla o necesita tu respuesta), todas (incluye cada turno terminado) o desactivadas.",
                          },
                          ui.row({ align: "center", gap: 4, shrink: false }, [
                            ui.button({
                              text: "Todas",
                              size: "small",
                              variant: notifications === "all" ? "primary" : "outline",
                              onPress: view.Handler(() => applyPatch({ notifications: "all" })),
                            }),
                            ui.button({
                              text: "Importantes",
                              size: "small",
                              variant: notifications === "important" ? "primary" : "outline",
                              onPress: view.Handler(() => applyPatch({ notifications: "important" })),
                            }),
                            ui.button({
                              text: "Desactivadas",
                              size: "small",
                              variant: notifications === "off" ? "primary" : "outline",
                              onPress: view.Handler(() => applyPatch({ notifications: "off" })),
                            }),
                          ]),
                        ),
                      ]
                    : []),
                ]),
                ...(verifyCommandEditor
                  ? [
                      (() => {
                        const verifyPending = parseVerifyCommandPendingConfirmation(snap.project);
                        const confirmingVerify = Boolean(
                          app.isConfirmingVerifyCommand?.(snap.project.id),
                        );
                        const verifyDraftChanged =
                          verifyCommandEditor.Text().trim() !== (snap.project.verifyCommand ?? "").trim();
                        return ui.col({ w: "full", gap: 4 }, [
                          ui.text("Comando de verificación (verifyCommand)", LABEL_FIELD),
                          ui.field({
                            key: "settings-verify-command",
                            editor: verifyCommandEditor,
                            placeholder: "Ej. pnpm run check",
                            mono: true,
                          }),
                          ui.text(
                            "Comando que los hilos ejecutarán para validar cambios antes de marcar la tarea como lista.",
                            TEXT_FAINT,
                          ),
                          ...(verifyPending
                            ? [
                                ui.frame(
                                  {
                                    key: "settings-verify-command-pending",
                                    direction: "col",
                                    w: "full",
                                    px: 10,
                                    py: 8,
                                    gap: 6,
                                    radius: 6,
                                    fill: "status-warning-bg",
                                    border: "border-weak",
                                    borderWidth: 1,
                                  },
                                  [
                                    ui.row({ align: "center", gap: 6 }, [
                                      ui.icon("circle-exclamation", {
                                        size: 12,
                                        tone: "warning",
                                        shrink: false,
                                      }),
                                      ui.text(
                                        "Pendiente de confirmación: este comando no se ejecutará automáticamente hasta aprobarlo.",
                                        {
                                          size: 11,
                                          color: "status-warning",
                                          wrap: true,
                                          grow: 1,
                                          shrink: true,
                                          minW: 0,
                                        },
                                      ),
                                    ]),
                                    ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
                                      ...(verifyDraftChanged
                                        ? [
                                            ui.text(
                                              "Guarda los cambios antes de confirmar el nuevo comando.",
                                              { size: 10, color: "text-weak", wrap: true, grow: 1, shrink: true, minW: 0 },
                                            ),
                                          ]
                                        : [ui.box({ grow: 1 })]),
                                      ui.button({
                                        key: "settings-confirm-verify-command",
                                        text: confirmingVerify ? "Confirmando..." : "Confirmar comando",
                                        icon: "check",
                                        size: "small",
                                        variant: "outline",
                                        disabled: confirmingVerify || verifyDraftChanged,
                                        loading: confirmingVerify,
                                        onPress: view.Handler(() => {
                                          app.handleConfirmVerifyCommand?.(snap.project.id);
                                        }),
                                      }),
                                    ]),
                                  ],
                                ),
                              ]
                            : []),
                        ]);
                      })(),
                    ]
                  : []),
                ...(maxConcurrentEditor
                  ? [
                      ui.col({ w: "full", gap: 4 }, [
                        ui.text("Máx. hilos simultáneos (0 = sin límite)", LABEL_FIELD),
                        ui.field({
                          key: "settings-max-concurrent-threads",
                          editor: maxConcurrentEditor,
                          placeholder: "0",
                          mono: true,
                        }),
                        ui.text(
                          "Si se supera este límite, los nuevos hilos quedarán en cola hasta que se libere hueco.",
                          TEXT_FAINT,
                        ),
                      ]),
                    ]
                  : []),

                ui.divider(),

                // Usage and cost section
                renderSettingsUsageSection(view, app, snap, usageState),

                ui.divider(),

                // Shared memory manager
                ui.col({ w: "full", gap: 8 }, [
                  ui.row({ w: "full", align: "center", justify: "between" }, [
                    ui.text(
                      `Memoria compartida (${snap.project.memory.length})`,
                      LABEL_MUTED,
                    ),
                    ui.text("Se guarda al instante", TEXT_FAINT),
                  ]),
                  ...(snap.project.memory.length === 0
                    ? [
                        ui.text(
                          "Aún no hay entradas de memoria compartida en este proyecto.",
                          TEXT_HINT,
                        ),
                      ]
                    : snap.project.memory.map((entry) =>
                        ui.frame(
                          {
                            key: `mem-${entry.key}`,
                            direction: "col",
                            w: "full",
                            px: 10,
                            py: 8,
                            gap: 4,
                            radius: 6,
                            fill: "surface-1",
                            border: "border-weak",
                            borderWidth: 1,
                          },
                          [
                            ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
                              ui.text(entry.key, {
                                size: 12,
                                weight: "semibold",
                                color: "text-strong",
                                mono: true,
                                noWrap: true,
                                truncate: true,
                              }),
                              ui.iconButton({
                                icon: "trash",
                                size: "small",
                                variant: "ghost",
                                label: `Borrar ${entry.key}`,
                                help: "Borrar entrada de memoria",
                                disabled: memoryBusyKey === entry.key,
                                onPress: view.Handler(() =>
                                  app.handleDeleteMemory(snap.project.id, entry.key),
                                ),
                              }),
                            ]),
                            ui.text(entry.content, {
                              size: 11,
                              color: "text-weak",
                              wrap: true,
                              selectable: true,
                            }),
                          ],
                        ),
                      )),

                  // Add memory inline card
                  ui.frame(
                    {
                      direction: "col",
                      w: "full",
                      px: 10,
                      py: 10,
                      gap: 8,
                      radius: 6,
                      fill: "surface-1",
                      border: "border-weak",
                      borderWidth: 1,
                    },
                    [
                      ui.text("Añadir o actualizar entrada", LABEL_FIELD),
                      ui.field({
                        key: "settings-mem-key",
                        editor: memoryKeyEditor,
                        placeholder: "Clave (ej. worktree-policy)",
                        mono: true,
                      }),
                      ui.field({
                        key: "settings-mem-content",
                        editor: memoryContentEditor,
                        placeholder: "Regla, decisión o contexto compartido...",
                        multiline: true,
                        maxH: 88,
                      }),
                      ui.row({ w: "full", justify: "end" }, [
                        ui.button({
                          text: addingMemory ? "Añadiendo..." : "Añadir memoria",
                          icon: "plus",
                          size: "small",
                          variant: "outline",
                          disabled: !canAddMemory,
                          loading: addingMemory,
                          onPress: view.Handler(() => app.handleWriteMemory(snap.project.id)),
                        }),
                      ]),
                    ],
                  ),
                ]),

                ui.divider(),

                // Advanced actions
                ui.col({ w: "full", gap: 8 }, [
                  ui.text("Avanzado", LABEL_MUTED),
                  ui.settingsRow(
                    {
                      id: "project-restart-coordinator",
                      title: "Reiniciar coordinador",
                      description:
                        "Crea una sesión nueva de Coordinador para este proyecto. Conserva los hilos, la memoria y los artefactos.",
                    },
                    ui.button({
                      text: "Reiniciar coordinador",
                      icon: "refresh",
                      size: "small",
                      variant: "outline",
                      onPress: view.Handler(() => app.handleRestartCoordinator(snap)),
                    }),
                  ),
                ]),
              ],
            ),

            // Fixed footer
            ui.col({ w: "full", shrink: false }, [
              ui.divider(),
              ui.row({ w: "full", px: 16, py: 12, align: "center", justify: "between", gap: 8 }, [
                ui.row({ align: "center", gap: 6, grow: 1, shrink: true, minW: 0 }, [
                  ...(hasUnsavedChanges
                    ? [
                        ui.icon("info", { size: 11, color: "status-warning", shrink: false }),
                        ui.text("Cambios sin guardar", {
                          size: 11,
                          color: "status-warning",
                          noWrap: true,
                        }),
                      ]
                    : []),
                ]),
                ui.row({ align: "center", gap: 8 }, [
                  ui.button({
                    text: "Cancelar",
                    variant: "ghost",
                    onPress: view.Handler(() => {
                      if (!hasUnsavedChanges) {
                        Dialog.Close();
                        return;
                      }
                      task.spawn(async () => {
                        const confirmed = await Dialog.ConfirmAsync({
                          title: "Cambios sin guardar",
                          body: "Hay cambios en los ajustes que todavía no has guardado. Si cierras ahora se descartarán.",
                          confirmLabel: "Descartar cambios",
                          cancelLabel: "Seguir editando",
                          destructive: true,
                        });
                        if (confirmed) Dialog.Close();
                      });
                    }),
                  }),
                  ui.button({
                    text: savingSettings ? "Guardando..." : "Guardar cambios",
                    variant: "primary",
                    disabled:
                      savingSettings ||
                      instructionsOverLimit ||
                      !settingsNameEditor.Text().trim(),
                    loading: savingSettings,
                    ...(instructionsOverLimit
                      ? { help: "Las instrucciones permanentes superan el máximo de 16.000 caracteres" }
                      : {}),
                    onPress: view.Handler(() => app.handleSaveProjectSettings(snap)),
                  }),
                ]),
              ]),
            ]),
          ]);
        },
      );
    },
  });
}
