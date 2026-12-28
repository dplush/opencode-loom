import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { canonicalPath } from "./paths.ts";

function withTempDir(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-paths-"));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("canonicalPath: un enlace simbólico y su destino dan la misma ruta", () => {
  withTempDir((dir) => {
    const real = path.join(dir, "Repo");
    const link = path.join(dir, "link");
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
    assert.equal(canonicalPath(link), canonicalPath(real));
  });
});

test("canonicalPath: las mayúsculas siguen el criterio del sistema de archivos", () => {
  withTempDir((dir) => {
    const real = path.join(dir, "Repo");
    const other = path.join(dir, "repo");
    fs.mkdirSync(real);
    const caseInsensitive = fs.existsSync(other);
    assert.equal(canonicalPath(other) === canonicalPath(real), caseInsensitive);
  });
});

test("canonicalPath: conserva los segmentos que aún no existen", () => {
  withTempDir((dir) => {
    assert.equal(
      canonicalPath(path.join(dir, "nuevo", "App.ts")),
      path.join(canonicalPath(dir), "nuevo", "App.ts"),
    );
  });
});

test("canonicalPath: no toca rutas vacías, relativas ni de otra plataforma", () => {
  const foreign: NodeJS.Platform = process.platform === "win32" ? "linux" : "win32";
  assert.equal(canonicalPath("   "), "");
  assert.equal(canonicalPath("src/App.ts"), "src/App.ts");
  assert.equal(canonicalPath(" C:\\Repos\\App ", foreign), "C:\\Repos\\App");
  if (process.platform !== "win32") {
    assert.equal(canonicalPath("C:\\Repos\\App"), "C:\\Repos\\App");
  }
});
