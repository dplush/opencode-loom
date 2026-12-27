import type { RpcBridgeActionContext } from "./rpc-bridge";
import { getNumber, unwrapRpc } from "./parsers-common";
import { clearSetupSelection, selectedSetupIndices } from "./suggested-threads";

export function createSuggestionActions(ctx: RpcBridgeActionContext) {
  const {
    Server,
    Sessions,
    Dialog,
    state,
    maps,
    signals,
    toastError,
    toastOk,
    storeSnapshotFromJson,
    refreshAll,
    reportRpcFailure,
  } = ctx;
  void Sessions;

  const rerouteId = (): string | undefined => Sessions.Routed()?.id;

  function startSuggestedThread(projectID: string, suggestionID: string): void {
    const key = `${projectID}:${suggestionID}`;
    if (state.suggestionBusyKey !== null || state.suggestionsBusyProjectId !== null) return;
    state.suggestionBusyKey = key;
    signals.panel();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "startSuggestedThread", {
          projectID,
          suggestionID,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo iniciar el hilo");
        } else if (storeSnapshotFromJson(res.json)) {
          toastOk("Hilo iniciado");
        } else {
          toastError("No se pudo recargar el proyecto tras iniciar el hilo");
        }
      } finally {
        state.suggestionBusyKey = null;
        signals.panel();
        refreshAll(rerouteId());
      }
    });
  }

  function startAllSuggestedThreads(projectID: string): void {
    if (state.suggestionsBusyProjectId !== null || state.suggestionBusyKey !== null) return;
    state.suggestionsBusyProjectId = projectID;
    signals.panel();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "startAllSuggestedThreads", {
          projectID,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudieron iniciar los hilos sugeridos");
        } else if (storeSnapshotFromJson(res.json)) {
          const startedCount = getNumber(unwrapRpc(res.json), "startedCount") ?? 0;
          toastOk(startedCount > 0 ? `${startedCount} hilos iniciados` : "Sin hilos por iniciar");
        } else {
          toastError("No se pudo recargar el proyecto tras iniciar los hilos");
        }
      } finally {
        state.suggestionsBusyProjectId = null;
        signals.panel();
        refreshAll(rerouteId());
      }
    });
  }

  function dismissSuggestedThread(projectID: string, suggestionID: string): void {
    const key = `${projectID}:${suggestionID}`;
    if (state.suggestionBusyKey !== null || state.suggestionsBusyProjectId !== null) return;
    state.suggestionBusyKey = key;
    signals.panel();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "dismissSuggestedThread", {
          projectID,
          suggestionID,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo descartar la sugerencia");
        } else if (!storeSnapshotFromJson(res.json)) {
          toastError("No se pudo recargar el proyecto tras descartar la sugerencia");
        } else {
          toastOk("Sugerencia descartada");
        }
      } finally {
        state.suggestionBusyKey = null;
        signals.panel();
        refreshAll(rerouteId());
      }
    });
  }

  function dismissAllSuggestedThreads(projectID: string): void {
    if (state.suggestionsBusyProjectId !== null || state.suggestionBusyKey !== null) return;
    task.spawn(async () => {
      const snap = maps.snapshotsByProject.get(projectID);
      const pendingCount = snap?.project.suggestedThreads?.length ?? 0;
      const confirmed = await Dialog.ConfirmAsync({
        title: "Descartar todas las sugerencias",
        body:
          pendingCount > 0
            ? `Se descartarán ${pendingCount} ${pendingCount === 1 ? "hilo sugerido" : "hilos sugeridos"} del Coordinador. Esta acción no se puede deshacer.`
            : "Se descartarán todos los hilos sugeridos del Coordinador. Esta acción no se puede deshacer.",
        confirmLabel: "Descartar todas",
        cancelLabel: "Cancelar",
        destructive: true,
      });
      if (!confirmed) return;
      if (state.suggestionsBusyProjectId !== null || state.suggestionBusyKey !== null) return;
      state.suggestionsBusyProjectId = projectID;
      signals.panel();
      try {
        const res = await Server.RpcAsync<unknown>("projects", "dismissSuggestedThread", {
          projectID,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudieron descartar las sugerencias");
        } else if (!storeSnapshotFromJson(res.json)) {
          toastError("No se pudo recargar el proyecto tras descartar las sugerencias");
        } else {
          toastOk("Sugerencias descartadas");
        }
      } finally {
        state.suggestionsBusyProjectId = null;
        signals.panel();
        refreshAll(rerouteId());
      }
    });
  }

  function applySetupRecommendations(projectID: string): void {
    if (state.setupBusyProjectId !== null) return;
    const snap = maps.snapshotsByProject.get(projectID);
    const recommendations = snap?.project.setupRecommendations ?? [];
    const enabledIndices = selectedSetupIndices(projectID, recommendations);
    state.setupBusyProjectId = projectID;
    signals.panel();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync<unknown>("projects", "applySetupRecommendations", {
          projectID,
          enabledIndices,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudo actualizar la configuración");
        } else if (storeSnapshotFromJson(res.json)) {
          clearSetupSelection(projectID);
          toastOk("Configuración actualizada");
        } else {
          toastError("No se pudo recargar el proyecto tras actualizar la configuración");
        }
      } finally {
        state.setupBusyProjectId = null;
        signals.panel();
        refreshAll(rerouteId());
      }
    });
  }

  function dismissSetupRecommendations(projectID: string): void {
    if (state.setupBusyProjectId !== null) return;
    task.spawn(async () => {
      const snap = maps.snapshotsByProject.get(projectID);
      const recommendationCount = snap?.project.setupRecommendations?.length ?? 0;
      const confirmed = await Dialog.ConfirmAsync({
        title: "Descartar recomendaciones",
        body:
          recommendationCount > 0
            ? `Se descartarán ${recommendationCount} ${recommendationCount === 1 ? "recomendación de configuración" : "recomendaciones de configuración"} sin aplicarlas. Esta acción no se puede deshacer.`
            : "Se descartarán las recomendaciones de configuración sin aplicarlas. Esta acción no se puede deshacer.",
        confirmLabel: "Descartar recomendaciones",
        cancelLabel: "Cancelar",
        destructive: true,
      });
      if (!confirmed) return;
      if (state.setupBusyProjectId !== null) return;
      state.setupBusyProjectId = projectID;
      signals.panel();
      try {
        const res = await Server.RpcAsync<unknown>("projects", "dismissSetupRecommendations", {
          projectID,
        });
        if (!res.ok) {
          reportRpcFailure(res, "No se pudieron descartar las recomendaciones");
        } else if (storeSnapshotFromJson(res.json)) {
          clearSetupSelection(projectID);
          toastOk("Recomendaciones descartadas");
        } else {
          toastError("No se pudo recargar el proyecto tras descartar las recomendaciones");
        }
      } finally {
        state.setupBusyProjectId = null;
        signals.panel();
        refreshAll(rerouteId());
      }
    });
  }

  return {
    startSuggestedThread,
    startAllSuggestedThreads,
    dismissSuggestedThread,
    dismissAllSuggestedThreads,
    applySetupRecommendations,
    dismissSetupRecommendations,
  };
}
