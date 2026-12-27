import { isCoordinatorOnlyTool } from "./security.ts";

export type SessionRole = "coordinator" | "worker";

export const COORDINATOR_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "project_report_status",
  "project_save_artifact",
]);

export interface ToolPruneResult {
  readonly removed: readonly string[];
  readonly removedChars: number;
}

function toolSchemaChars(tool: unknown): number {
  if (typeof tool !== "object" || tool === null) return 0;
  try {
    return JSON.stringify(tool).length;
  } catch {
    return 0;
  }
}

/**
 * Removes tool definitions that do not apply to the calling session role.
 * Mutates the tools record in place (the host context hook exposes it mutable)
 * and returns which tools were removed plus the schema characters saved.
 */
export function pruneSessionTools(
  tools: Record<string, unknown> | undefined,
  role: SessionRole,
): ToolPruneResult {
  if (!tools) return { removed: [], removedChars: 0 };
  const removed: string[] = [];
  let removedChars = 0;
  for (const name of Object.keys(tools)) {
    const shouldRemove =
      role === "worker" ? isCoordinatorOnlyTool(name) : COORDINATOR_HIDDEN_TOOLS.has(name);
    if (!shouldRemove) continue;
    removedChars += toolSchemaChars(tools[name]);
    delete tools[name];
    removed.push(name);
  }
  return { removed, removedChars };
}
