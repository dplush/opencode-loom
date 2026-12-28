import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { planProjectOwners, projectBadge, type ProjectRowState } from "../gui/project-badge.ts";

const project = (over: Partial<ProjectRowState> = {}): ProjectRowState => ({
  coordinatorSessionID: "ses_1",
  waitingCount: 0,
  workingCount: 0,
  paused: false,
  ...over,
});

const readRepo = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

test("[project-badge] lo que espera respuesta va antes que lo que trabaja", () => {
  assert.equal(projectBadge(project({ waitingCount: 1, workingCount: 3 })), "1 te espera");
  assert.equal(projectBadge(project({ waitingCount: 2 })), "2 te esperan");
  assert.equal(projectBadge(project({ workingCount: 3, paused: true })), "3 en marcha");
  assert.equal(projectBadge(project({ paused: true })), "Pausado");
  assert.equal(projectBadge(project()), "Proyecto");
});

test("[project-badge] con las notificaciones apagadas no reclama respuesta", () => {
  assert.equal(projectBadge(project({ waitingCount: 2, workingCount: 1, notifications: "off" })), "1 en marcha");
});

test("[project-badge] solo se ocultan de la lista los proyectos archivados", () => {
  const owners = planProjectOwners([
    project(),
    project({ coordinatorSessionID: "ses_2", archived: true }),
    project({ coordinatorSessionID: "" }),
  ]);
  assert.deepEqual(Array.from(owners.entries()), [
    ["ses_1", { badge: "Proyecto", hideFromList: false }],
    ["ses_2", { badge: "Proyecto", hideFromList: true }],
  ]);
});

test("[project-badge] Loom no pinta su propia sección y los archivados siguen en Inicio", () => {
  for (const file of ["gui/init.ts", "gui/init-slots.ts", "gui/sidebar.ts", "gui/home-projects.ts"]) {
    assert.ok(!readRepo(file).includes('at: "sidebar.section"'), `${file} vuelve a añadir la sección`);
  }
  const home = readRepo("gui/home-projects.ts");
  const memo = home.slice(home.indexOf('"home-projects"'), home.indexOf('"home-projects"') + 200);
  assert.ok(memo.includes("archivedOpen"), "abrir Archivados debe invalidar el memo de Inicio");
  assert.ok(home.includes("app.handleUnarchiveProject(project)"));
});
