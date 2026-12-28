import type { ProjectsRpcContext, ProjectsRpcDeps } from "./rpc-handlers-deps.ts";
import { readBool, readString } from "./server-helpers.ts";

export function createLifecycleRpcHandlers(deps: ProjectsRpcDeps) {
  return {
    archiveProject: async (rawInput: unknown, context: ProjectsRpcContext<"archiveProject">) => {
      const projectID = readString(rawInput, "projectID") ?? "";
      const snapshot = await deps.archiveProject(projectID);
      if (!snapshot) return context.error("not_found", "Project not found", { projectID });
      return { snapshot: { ...snapshot } };
    },
    unarchiveProject: async (rawInput: unknown, context: ProjectsRpcContext<"unarchiveProject">) => {
      const projectID = readString(rawInput, "projectID") ?? "";
      const snapshot = await deps.unarchiveProject(projectID);
      if (!snapshot) return context.error("not_found", "Project not found", { projectID });
      return { snapshot: { ...snapshot } };
    },
    getQuotaStatus: async (rawInput: unknown) => {
      const status = await deps.quota.read(readBool(rawInput, "force") === true);
      return { ...status, providers: status.providers.map((provider) => ({ ...provider })) };
    },
    getUsageBreakdown: async () => deps.usage.breakdown(),
    restartCoordinator: async (rawInput: unknown, context: ProjectsRpcContext<"restartCoordinator">) => {
      const projectID = readString(rawInput, "projectID") ?? "";
      const snapshot = await deps.restartCoordinator(projectID);
      if (!snapshot) return context.error("not_found", "Project not found", { projectID });
      return { snapshot: { ...snapshot } };
    },
  };
}
