import type { ProjectRecord } from "./types.ts";

/**
 * v0.12 verifyCommand approval gate (F6).
 *
 * `verifyCommand` is arbitrary shell execution that auto-runs whenever a
 * worker thread finishes after touching files. To keep a changed (but not yet
 * user-confirmed) command from executing, the project records a
 * `verifyCommandPendingConfirmation` flag. The flag is set when the command
 * is changed through `updateProject` and cleared by the explicit
 * `confirmVerifyCommand` approval. The event loop only auto-runs the command
 * when it is approved.
 */

export function shouldRunVerifyCommand(
  project: Pick<ProjectRecord, "verifyCommand" | "verifyCommandPendingConfirmation"> | undefined,
): boolean {
  if (!project) return false;
  const command = project.verifyCommand?.trim();
  if (!command) return false;
  return project.verifyCommandPendingConfirmation !== true;
}

export function markVerifyCommandPendingConfirmation(project: ProjectRecord): ProjectRecord {
  return { ...project, verifyCommandPendingConfirmation: true };
}

export function clearVerifyCommandPendingConfirmation(project: ProjectRecord): ProjectRecord {
  return { ...project, verifyCommandPendingConfirmation: undefined };
}
