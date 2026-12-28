import type { RpcBridgeActionContext } from "./rpc-bridge";
import { emptyAutomationsState } from "./format";
import { instructionsLimitError } from "./input-limits";
import { normalizeNotificationSetting } from "./notifications";
import { getBool, unwrapRpc } from "./parsers-common";
import {
  buildVerifyCommandDialogBody,
  readSavedVerifyCommand,
} from "./settings-verify-state";
import { parseAutomationsPayload, parseWorkspaceOverview } from "./parsers-projects";
import type {
  CrossProjectApprovalDecision,
  ProjectRecord,
  ProjectSettingFieldPatch,
  ProjectSnapshot,
  ProjectSummary,
} from "./types";

export function createSettingsActions(ctx: RpcBridgeActionContext) {
  const {
    Server,
    Sessions,
    Tabs,
    Layout,
    Dialog,
    Toast,
    editors,
    state,
    maps,
    signals,
    callbacks,
    toastError,
    toastOk,
    storeSnapshotFromJson,
    refreshAll,
    reportRpcFailure,
  } = ctx;
  void Toast;
  void callbacks;
  const pendingSettingFields = new Set<string>();
  let restartingCoordinator = false;

  function syncSettingsFieldsFromProject(project: ProjectRecord): void {
    state.settingsPinned = project.pinned;
    state.settingsPaused = project.paused;
    state.settingsCrossProject = Boolean(project.allowCrossProjectMessaging);
    state.settingsExternalAccess = Boolean(project.allowExternalAccess);
    state.settingsAutoFixCi = Boolean(project.autoFixCi);
    state.settingsAutoEscalateTier = Boolean(project.autoEscalateTier);
    state.settingsAutoContinueAfterLimit = project.autoContinueAfterLimit !== false;
    state.settingsNotifications = normalizeNotificationSetting(project.notifications);
    state.settingsIcon = project.icon ?? "folder";
    state.settingsColor = project.color ?? "";
  }

  function applySettingsFieldsToState(patch: ProjectSettingFieldPatch): void {
    if (patch.pinned !== undefined) state.settingsPinned = patch.pinned;
    if (patch.paused !== undefined) state.settingsPaused = patch.paused;
    if (patch.allowCrossProjectMessaging !== undefined) state.settingsCrossProject = patch.allowCrossProjectMessaging;
    if (patch.allowExternalAccess !== undefined) state.settingsExternalAccess = patch.allowExternalAccess;
    if (patch.autoFixCi !== undefined) state.settingsAutoFixCi = patch.autoFixCi;
    if (patch.autoEscalateTier !== undefined) state.settingsAutoEscalateTier = patch.autoEscalateTier;
    if (patch.autoContinueAfterLimit !== undefined) state.settingsAutoContinueAfterLimit = patch.autoContinueAfterLimit;
    if (patch.notifications !== undefined) state.settingsNotifications = patch.notifications;
    if (patch.icon !== undefined) state.settingsIcon = patch.icon.trim() || "folder";
    if (patch.color !== undefined) state.settingsColor = patch.color.trim();
  }

  function describeSettingsPatch(patch: ProjectSettingFieldPatch): string {
    if (patch.pinned !== undefined) return patch.pinned ? "Proyecto fijado" : "Proyecto desfijado";
    if (patch.paused !== undefined) return patch.paused ? "Coordinador pausado" : "Coordinador reanudado";
    if (patch.allowCrossProjectMessaging !== undefined) {
      return patch.allowCrossProjectMessaging
        ? "Mensajes entre proyectos activados"
        : "Mensajes entre proyectos desactivados";
    }
    if (patch.allowExternalAccess !== undefined) {
      return patch.allowExternalAccess ? "Acceso externo permitido" : "Acceso externo restringido";
    }
    if (patch.autoFixCi !== undefined) return patch.autoFixCi ? "Auto-fix de CI activado" : "Auto-fix de CI desactivado";
    if (patch.autoEscalateTier !== undefined) {
      return patch.autoEscalateTier ? "Auto-escalado de tier activado" : "Auto-escalado de tier desactivado";
    }
    if (patch.autoContinueAfterLimit !== undefined) {
      return patch.autoContinueAfterLimit
        ? "Continuación automática activada"
        : "Continuación automática desactivada";
    }
    if (patch.notifications !== undefined) return "Notificaciones actualizadas";
    if (patch.icon !== undefined) return "Icono actualizado";
    if (patch.color !== undefined) return patch.color.trim() ? "Color actualizado" : "Color restablecido";
    return "Ajustes actualizados";
  }

  function applyProjectSettingPatch(projectID: string, patch: ProjectSettingFieldPatch): void {
    const fields = Object.keys(patch);
    if (fields.length === 0) return;
    const busyKey = fields.sort().join(",");
    if (pendingSettingFields.has(busyKey)) return;
    pendingSettingFields.add(busyKey);
    applySettingsFieldsToState(patch);
    signals.changed();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "updateProject", { projectID, ...patch });
        if (!res.ok) {
          const current = maps.snapshotsByProject.get(projectID);
          if (current) syncSettingsFieldsFromProject(current.project);
          reportRpcFailure(res, "No se pudo guardar el ajuste");
          return;
        }
        const nextSnap = storeSnapshotFromJson(res.json);
        if (nextSnap) syncSettingsFieldsFromProject(nextSnap.project);
        toastOk(describeSettingsPatch(patch));
        refreshAll();
      } finally {
        pendingSettingFields.delete(busyKey);
        signals.all();
      }
    });
  }

  function loadAutomations(projectID: string, force = false): void {
    const current = maps.automationsByProject.get(projectID) ?? emptyAutomationsState();
    if (current.loading || (current.loaded && !force)) return;
    maps.automationsByProject.set(projectID, { ...current, loading: true, error: null });
    signals.panel();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "listAutomations", { projectID });
        if (!res.ok) {
          const errText = (res.error ?? res.text ?? "").toLowerCase();
          const looksDisabled =
            res.status === 404 || res.status === 403 || res.status === 501 ||
            errText.includes("disabled") || errText.includes("desactivad");
          maps.automationsByProject.set(projectID, {
            loading: false,
            loaded: true,
            disabled: looksDisabled,
            disabledReason: looksDisabled
              ? res.error || "Las tareas programadas están desactivadas en el servidor."
              : null,
            error: looksDisabled ? null : res.error ?? `Error ${res.status}`,
            items: [],
          });
          return;
        }
        const parsed = parseAutomationsPayload(unwrapRpc(res.json));
        maps.automationsByProject.set(projectID, {
          loading: false,
          loaded: true,
          disabled: parsed.disabled,
          disabledReason: parsed.disabledReason,
          error: null,
          items: parsed.items,
        });
      } catch (err) {
        maps.automationsByProject.set(projectID, {
          loading: false,
          loaded: true,
          disabled: false,
          disabledReason: null,
          error: String(err),
          items: [],
        });
      } finally {
        signals.panel();
      }
    });
  }

  function handleCreateAutomation(): void {
    if (state.creatingAutomation || !state.automationProjectId) return;
    const name = editors.automationNameEditor.Text().trim();
    const rawSchedule = editors.automationScheduleEditor.Text().trim();
    const prompt = editors.automationPromptEditor.Text().trim();
    if (!name || !rawSchedule || !prompt) return;
    const projectID = state.automationProjectId;
    const kind = state.automationTriggerKind;
    const schedule =
      kind === "every" && !/^every\s+/i.test(rawSchedule)
        ? `every ${rawSchedule}`
        : kind === "at" && !/^at\s+/i.test(rawSchedule)
          ? `at ${rawSchedule}`
          : rawSchedule;

    state.creatingAutomation = true;
    signals.changed();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "createAutomation", { projectID, name, prompt, schedule });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo crear la automatización");
          return;
        }
        Dialog.Close();
        toastOk(`Automatización "${name}" programada`);
        loadAutomations(projectID, true);
      } finally {
        state.creatingAutomation = false;
        signals.changed();
      }
    });
  }

  function handleDeleteAutomation(projectID: string, automationId: string): void {
    if (state.deletingAutomationId === automationId) return;
    task.spawn(async () => {
      const confirmed = await Dialog.ConfirmAsync({
        title: "Eliminar tarea programada",
        body: "¿Seguro que quieres eliminar esta automatización?",
        confirmLabel: "Eliminar",
        cancelLabel: "Cancelar",
        destructive: true,
      });
      if (!confirmed) return;
      state.deletingAutomationId = automationId;
      signals.panel();
      try {
        const res = await Server.RpcAsync<unknown>("projects", "deleteAutomation", {
          projectID,
          automationID: automationId,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo eliminar la automatización");
          return;
        }
        const deleted = getBool(unwrapRpc(res.json), "deleted") === true;
        if (!deleted) {
          toastError("No se pudo eliminar la automatización");
          loadAutomations(projectID, true);
          return;
        }
        toastOk("Automatización eliminada");
        loadAutomations(projectID, true);
      } finally {
        state.deletingAutomationId = null;
        signals.panel();
      }
    });
  }

  function handleToggleProjectPin(project: ProjectSummary): void {
    const nextPinned = !project.pinned;
    task.spawn(async () => {
      const res = await Server.RpcAsync<unknown>("projects", "updateProject", {
        projectID: project.id,
        pinned: nextPinned,
      });
      if (!res.ok) {
        reportRpcFailure(res, "No se pudo actualizar el proyecto");
        return;
      }
      storeSnapshotFromJson(res.json);
      toastOk(nextPinned ? "Proyecto fijado" : "Proyecto desfijado");
      refreshAll();
    });
  }

  function handleToggleProjectPause(project: ProjectSummary): void {
    const nextPaused = !project.paused;
    task.spawn(async () => {
      const res = await Server.RpcAsync<unknown>("projects", "updateProject", {
        projectID: project.id,
        paused: nextPaused,
      });
      if (!res.ok) {
        reportRpcFailure(res, "No se pudo cambiar el estado del proyecto");
        return;
      }
      storeSnapshotFromJson(res.json);
      toastOk(nextPaused ? "Proyecto pausado" : "Proyecto reanudado");
      refreshAll();
    });
  }

  function handleArchiveProject(project: ProjectSummary): void {
    task.spawn(async () => {
      const confirmed = await Dialog.ConfirmAsync({
        title: `Archivar "${project.name}"`,
        body: "Se detendrán los hilos en curso y el proyecto se ocultará de la barra lateral. Podrás recuperarlo desde Archivados.",
        confirmLabel: "Archivar",
        cancelLabel: "Cancelar",
        destructive: true,
      });
      if (!confirmed) return;
      const res = await Server.RpcAsync<unknown>("projects", "archiveProject", { projectID: project.id });
      if (!res.ok) {
        reportRpcFailure(res, "No se pudo archivar el proyecto");
        return;
      }
      storeSnapshotFromJson(res.json);
      toastOk(`Proyecto "${project.name}" archivado`);
      refreshAll();
    });
  }

  function handleUnarchiveProject(project: ProjectSummary): void {
    task.spawn(async () => {
      const res = await Server.RpcAsync<unknown>("projects", "unarchiveProject", { projectID: project.id });
      if (!res.ok) {
        reportRpcFailure(res, "No se pudo desarchivar el proyecto");
        return;
      }
      storeSnapshotFromJson(res.json);
      toastOk(`Proyecto "${project.name}" desarchivado`);
      refreshAll();
    });
  }

  function handleProjectNotifications(project: ProjectSummary): void {
    task.spawn(async () => {
      const current = project.notifications ?? "important";
      const picked = await Dialog.SelectAsync({
        title: `Notificaciones de "${project.name}"`,
        body: "Elige cuándo quieres recibir avisos de este proyecto:",
        options: [
          {
            value: "all",
            label: "Todas",
            description: "Cada turno terminado, fallos y avisos que necesiten tu respuesta.",
          },
          {
            value: "important",
            label: "Importantes",
            description: "Cuando el Coordinador publica, un hilo falla o necesita tu respuesta.",
          },
          {
            value: "off",
            label: "Desactivadas",
            description: "Sin avisos de escritorio ni punto rojo.",
          },
        ],
      });
      if (!picked || picked === current) return;
      const res = await Server.RpcAsync<unknown>("projects", "updateProject", {
        projectID: project.id,
        notifications: picked,
      });
      if (!res.ok) {
        reportRpcFailure(res, "No se pudieron guardar las notificaciones");
        return;
      }
      storeSnapshotFromJson(res.json);
      toastOk("Notificaciones actualizadas");
      refreshAll();
    });
  }

  function handleRestartCoordinator(snap: ProjectSnapshot): void {
    if (restartingCoordinator) return;
    task.spawn(async () => {
      const confirmed = await Dialog.ConfirmAsync({
        title: `Reiniciar coordinador en "${snap.project.name}"`,
        body: "Se creará una sesión nueva de Coordinador. Los hilos, la memoria y los artefactos se conservan; la conversación anterior seguirá en su pestaña.",
        confirmLabel: "Reiniciar coordinador",
        cancelLabel: "Cancelar",
      });
      if (!confirmed || restartingCoordinator) return;
      restartingCoordinator = true;
      try {
        const previousCoordinatorSessionID = snap.project.coordinatorSessionID;
        const res = await Server.RpcAsync<unknown>("projects", "restartCoordinator", {
          projectID: snap.project.id,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo reiniciar el Coordinador");
          return;
        }
        const nextSnap = storeSnapshotFromJson(res.json);
        if (!nextSnap) {
          toastError("No se pudo recargar el proyecto tras reiniciar el Coordinador");
          return;
        }
        if (previousCoordinatorSessionID !== nextSnap.project.coordinatorSessionID) {
          maps.snapshotsBySession.delete(previousCoordinatorSessionID);
        }
        maps.snapshotsByProject.set(nextSnap.project.id, nextSnap);
        Dialog.Close();
        Tabs.Open({ sessionId: nextSnap.project.coordinatorSessionID, focus: true });
        Layout.OpenPanel("overview");
        toastOk("Coordinador reiniciado");
        refreshAll(nextSnap.project.coordinatorSessionID);
      } finally {
        restartingCoordinator = false;
        signals.all();
      }
    });
  }

  function handleDeleteProject(project: ProjectSummary): void {
    task.spawn(async () => {
      const confirmed = await Dialog.ConfirmAsync({
        title: `Eliminar "${project.name}"`,
        body: "Se eliminará el proyecto y su lista de hilos registrados. Esta acción no se puede deshacer.",
        confirmLabel: "Eliminar proyecto",
        cancelLabel: "Cancelar",
        destructive: true,
      });
      if (!confirmed) return;
      const res = await Server.RpcAsync<unknown>("projects", "deleteProject", { projectID: project.id });
      if (!res.ok) {
        reportRpcFailure(res, "No se pudo eliminar el proyecto");
        return;
      }
      const deletedSnap = maps.snapshotsByProject.get(project.id);
      if (deletedSnap) {
        maps.snapshotsBySession.delete(deletedSnap.project.coordinatorSessionID);
        for (const t of deletedSnap.threads) {
          maps.snapshotsBySession.delete(t.sessionID);
          maps.timelinesByThread.delete(t.id);
          maps.lastKnownThreadStatuses.delete(t.id);
          callbacks.releaseThreadDiff(t.sessionID);
          if (state.selectedThreadId === t.id) state.selectedThreadId = null;
        }
      }
      maps.initializedProjects.delete(project.id);
      maps.snapshotsByProject.delete(project.id);
      maps.selectedThreadByProject.delete(project.id);
      maps.automationsByProject.delete(project.id);
      maps.usageByProject.delete(project.id);
      state.projects = state.projects.filter((item) => item.id !== project.id);
      callbacks.updateAppBadge();
      callbacks.ensureLiveElapsedTicker();
      signals.all();
      toastOk(`Proyecto "${project.name}" eliminado`);
      refreshAll();
    });
  }

  function handleSaveProjectSettings(snap: ProjectSnapshot): void {
    const name = editors.settingsNameEditor.Text().trim();
    if (!name) {
      toastError("El nombre del proyecto no puede estar vacío");
      return;
    }
    if (state.savingSettings) return;
    const rawMax = editors.settingsMaxConcurrentEditor.Text().trim();
    const parsedMax = rawMax === "" ? 0 : Number(rawMax);
    if (!Number.isFinite(parsedMax) || parsedMax < 0) {
      toastError("Máx. hilos simultáneos debe ser un número mayor o igual a 0");
      return;
    }

    const projectID = snap.project.id;
    const goal = editors.settingsGoalEditor.Text().trim();
    const instructions = editors.settingsInstructionsEditor.Text().trim();
    const instructionsError = instructionsLimitError(instructions);
    if (instructionsError) {
      toastError(instructionsError);
      return;
    }
    const pinned = state.settingsPinned;
    const paused = state.settingsPaused;
    const coordinatorModel = editors.settingsCoordinatorModelEditor.Text().trim();
    const threadModel = editors.settingsThreadModelEditor.Text().trim();
    const modelTiers = {
      fast: editors.settingsTierFastEditor.Text().trim(),
      standard: editors.settingsTierStandardEditor.Text().trim(),
      heavy: editors.settingsTierHeavyEditor.Text().trim(),
    };
    const allowCrossProjectMessaging = state.settingsCrossProject;
    const allowExternalAccess = state.settingsExternalAccess;
    const allowExternalAccessChanged = allowExternalAccess !== Boolean(snap.project.allowExternalAccess);
    const previousVerifyCommand = readSavedVerifyCommand(snap.project);
    const threadStartMode = state.settingsThreadStartMode;
    const maxConcurrentThreads = Math.floor(parsedMax);
    const verifyCommand = editors.settingsVerifyCommandEditor.Text().trim();
    const autoFixCi = state.settingsAutoFixCi;
    const autoEscalateTier = state.settingsAutoEscalateTier;
    const autoContinueAfterLimit = state.settingsAutoContinueAfterLimit;
    const notifications = state.settingsNotifications;
    const icon = state.settingsIcon.trim();
    const color = state.settingsColor.trim();

    state.savingSettings = true;
    signals.changed();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "updateProject", {
          projectID, name, goal, instructions, pinned, paused, coordinatorModel, threadModel,
          modelTiers, allowCrossProjectMessaging, maxConcurrentThreads, verifyCommand, autoFixCi, autoEscalateTier,
          autoContinueAfterLimit, notifications, threadStartMode, icon, color,
          ...(allowExternalAccessChanged ? { allowExternalAccess } : {}),
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudieron guardar los ajustes");
          return;
        }
        const savedSnap = storeSnapshotFromJson(res.json);
        if (!savedSnap) {
          toastError("No se pudo recargar el proyecto tras guardar los ajustes");
          return;
        }
        syncSettingsFieldsFromProject(savedSnap.project);
        toastOk("Ajustes del proyecto guardados");
        const savedVerifyCommand = readSavedVerifyCommand(savedSnap.project);
        if (savedVerifyCommand.length > 0 && savedVerifyCommand !== previousVerifyCommand) {
          Dialog.Close();
          const confirmed = await Dialog.ConfirmAsync({
            title: "Confirmar comando de verificación",
            body: buildVerifyCommandDialogBody(savedVerifyCommand),
            confirmLabel: "Confirmar comando",
            cancelLabel: "Dejar pendiente",
          });
          if (confirmed) {
            const confirmRes = await Server.RpcAsync<unknown>("projects", "confirmVerifyCommand", {
              projectID,
              verifyCommand: savedVerifyCommand,
            });
            if (!confirmRes.ok) {
              reportRpcFailure(confirmRes, "No se pudo confirmar el comando de verificación");
            } else if (!storeSnapshotFromJson(confirmRes.json)) {
              toastError("No se pudo recargar el proyecto tras confirmar el comando");
            } else {
              toastOk("Comando de verificación confirmado");
            }
          } else {
            Toast.Info(
              "Comando de verificación pendiente",
              "Puedes confirmarlo desde Ajustes cuando quieras.",
            );
          }
        }
        Dialog.Close();
        refreshAll(Sessions.Routed()?.id);
      } finally {
        state.savingSettings = false;
        signals.all();
      }
    });
  }

  function handleWriteMemory(projectID: string): void {
    const key = editors.memoryKeyEditor.Text().trim();
    const content = editors.memoryContentEditor.Text().trim();
    if (!key || !content || state.addingMemory) return;
    state.addingMemory = true;
    signals.changed();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "writeMemory", { projectID, key, content });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo guardar la memoria");
          return;
        }
        if (!storeSnapshotFromJson(res.json)) {
          toastError("No se pudo recargar el proyecto tras guardar la memoria");
          return;
        }
        editors.memoryKeyEditor.SetText("");
        editors.memoryContentEditor.SetText("");
        toastOk(`Memoria "${key}" guardada`);
      } finally {
        state.addingMemory = false;
        signals.all();
      }
    });
  }

  function handleDeleteMemory(projectID: string, key: string): void {
    if (state.memoryBusyKey === key) return;
    task.spawn(async () => {
      const confirmed = await Dialog.ConfirmAsync({
        title: "Eliminar entrada de memoria",
        body: `Se eliminará la entrada "${key}" de la memoria compartida del proyecto. Esta acción no se puede deshacer.`,
        confirmLabel: "Eliminar",
        cancelLabel: "Cancelar",
        destructive: true,
      });
      if (!confirmed) return;
      if (state.memoryBusyKey === key) return;
      state.memoryBusyKey = key;
      signals.changed();
      signals.panel();
      try {
        const res = await Server.RpcAsync<unknown>("projects", "deleteMemory", { projectID, key });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo borrar la entrada de memoria");
          return;
        }
        if (!storeSnapshotFromJson(res.json)) {
          toastError("No se pudo recargar el proyecto tras eliminar la memoria");
          return;
        }
        toastOk(`Memoria "${key}" eliminada`);
      } finally {
        state.memoryBusyKey = null;
        signals.all();
      }
    });
  }

  function loadWorkspaceOverview(silent = false, suppressInitialSignal = false): void {
    if (state.missionControlLoading) {
      state.missionControlPendingRefresh = true;
      if (!silent) state.missionControlPendingSilent = false;
      return;
    }
    state.missionControlLoading = true;
    state.missionControlPendingRefresh = false;
    state.missionControlPendingSilent = true;
    if (!silent) state.missionControlError = null;
    state.missionControlRevision += 1;
    if (!suppressInitialSignal) signals.missionControl();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "getWorkspaceOverview", {});
        if (!res.ok) {
          state.missionControlError = res.error ?? `Error ${res.status} al cargar Mission Control`;
        } else {
          state.missionControlOverview = parseWorkspaceOverview(unwrapRpc(res.json));
          state.missionControlError = null;
        }
      } catch (err) {
        state.missionControlError = String(err);
      } finally {
        state.missionControlLoading = false;
        state.missionControlRevision += 1;
        signals.missionControl();
        if (state.missionControlPendingRefresh) {
          const nextSilent = state.missionControlPendingSilent;
          state.missionControlPendingRefresh = false;
          state.missionControlPendingSilent = true;
          loadWorkspaceOverview(nextSilent);
        }
      }
    });
  }

  function handleDecideCrossProjectApproval(
    approvalID: string,
    decision: CrossProjectApprovalDecision,
    sessionId?: string,
  ): void {
    if (!approvalID || maps.pendingPermissionBusy.has(approvalID)) return;
    maps.pendingPermissionBusy.add(approvalID);
    signals.panel();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "decideCrossProjectMessage", {
          approvalID,
          decision,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo responder a la solicitud");
          return;
        }
        const label =
          decision === "deny"
            ? "Solicitud denegada"
            : decision === "always"
              ? "Solicitud permitida siempre"
              : "Solicitud permitida una vez";
        toastOk(label);
        refreshAll(sessionId);
      } finally {
        maps.pendingPermissionBusy.delete(approvalID);
        signals.panel();
      }
    });
  }

  return {
    loadAutomations,
    handleCreateAutomation,
    handleDeleteAutomation,
    handleToggleProjectPin,
    handleToggleProjectPause,
    handleArchiveProject,
    handleUnarchiveProject,
    handleProjectNotifications,
    handleRestartCoordinator,
    handleDeleteProject,
    handleSaveProjectSettings,
    handleWriteMemory,
    handleDeleteMemory,
    handleDecideCrossProjectApproval,
    loadWorkspaceOverview,
    applyProjectSettingPatch,
  };
}
