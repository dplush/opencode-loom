/** Pure rules for how a project's Coordinator chat shows in the host's session list. */

export interface ProjectRowState {
  readonly coordinatorSessionID: string;
  readonly waitingCount: number;
  readonly workingCount: number;
  readonly paused: boolean;
  readonly archived?: boolean;
  readonly notifications?: string;
}

export interface ProjectRowOwner {
  readonly badge: string;
  readonly hideFromList: boolean;
}

export function projectBadge(project: ProjectRowState): string {
  if (project.waitingCount > 0 && project.notifications !== "off") {
    return project.waitingCount === 1 ? "1 te espera" : `${project.waitingCount} te esperan`;
  }
  if (project.workingCount > 0) return `${project.workingCount} en marcha`;
  return project.paused ? "Pausado" : "Proyecto";
}

export function planProjectOwners(projects: readonly ProjectRowState[]): Map<string, ProjectRowOwner> {
  const owners = new Map<string, ProjectRowOwner>();
  for (const project of projects) {
    if (!project.coordinatorSessionID) continue;
    owners.set(project.coordinatorSessionID, {
      badge: projectBadge(project),
      hideFromList: project.archived === true,
    });
  }
  return owners;
}
