import { formatRpcActionError } from "./rpc-failure";
import { getProp, isProjectSnapshot, unwrapRpc } from "./parsers-common";
import type { ProjectSnapshot, ProjectsApp } from "./types";

export {
  buildVerifyCommandDialogBody,
  hasCrossProjectPermissions,
  isVerifyCommandPending,
  readCrossProjectPermissionLists,
  readSavedVerifyCommand,
} from "./settings-verify-state";
export type { CrossProjectPermissionLists } from "./settings-verify-state";

function snapshotFromRpc(json: unknown): ProjectSnapshot | null {
  const rawSnapshot = getProp(unwrapRpc(json), "snapshot");
  return isProjectSnapshot(rawSnapshot) ? rawSnapshot : null;
}

export async function confirmVerifyCommandForApp(
  app: ProjectsApp,
  projectID: string,
  verifyCommand: string,
): Promise<boolean> {
  try {
    const res = await app.services.Server.RpcAsync<unknown>("projects", "confirmVerifyCommand", {
      projectID,
      verifyCommand,
    });
    if (!res.ok) {
      app.services.Toast.Show({
        title: formatRpcActionError(res, "No se pudo confirmar el comando de verificación"),
        variant: "error",
      });
      return false;
    }
    const saved = snapshotFromRpc(res.json);
    if (!saved) {
      app.services.Toast.Show({
        title: "No se pudo recargar el proyecto tras confirmar el comando",
        variant: "error",
      });
      return false;
    }
    app.storeSnapshot(saved);
    app.services.Toast.Show({ title: "Comando de verificación confirmado", variant: "success" });
    app.refreshAll();
    app.notifyChanged();
    return true;
  } catch (error) {
    app.services.Toast.Show({
      title: "No se pudo confirmar el comando de verificación",
      description: String(error),
      variant: "error",
    });
    return false;
  }
}

export async function revokeCrossProjectPermissionsForApp(
  app: ProjectsApp,
  projectID: string,
): Promise<boolean> {
  try {
    const res = await app.services.Server.RpcAsync<unknown>("projects", "updateProject", {
      projectID,
      revokeCrossProjectPermissions: true,
    });
    if (!res.ok) {
      app.services.Toast.Show({
        title: formatRpcActionError(res, "No se pudieron revocar los permisos entre proyectos"),
        variant: "error",
      });
      return false;
    }
    const saved = snapshotFromRpc(res.json);
    if (!saved) {
      app.services.Toast.Show({
        title: "No se pudo recargar el proyecto tras revocar los permisos",
        variant: "error",
      });
      return false;
    }
    app.storeSnapshot(saved);
    app.services.Toast.Show({ title: "Permisos entre proyectos revocados", variant: "success" });
    app.refreshAll();
    app.notifyChanged();
    return true;
  } catch (error) {
    app.services.Toast.Show({
      title: "No se pudieron revocar los permisos entre proyectos",
      description: String(error),
      variant: "error",
    });
    return false;
  }
}
