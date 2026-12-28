import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { findFileCollision, normalizeRepoFilePath } from "./queue.ts";
import { redactSensitiveText, resolveSafeArtifactPath } from "./security.ts";
import { isSameDir, normalizeDir } from "./server-helpers.ts";
import type { ThreadRecord } from "./types.ts";

function withTempDirSync(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-v013-"));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "loom-v013-"));
  try {
    await run(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: "thr_a",
    projectID: "proj_a",
    sessionID: "ses_a",
    title: "Worker",
    goal: "Test",
    status: "working",
    subtitle: "Working",
    directory: "/tmp",
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function dirLinkType(): "dir" | "junction" {
  return process.platform === "win32" ? "junction" : "dir";
}

test("[v013][server-helpers] normalizeDir e isSameDir comparan symlinks y mayúsculas según el disco", () => {
  withTempDirSync((dir) => {
    const repo = path.join(dir, "Repo");
    const link = path.join(dir, "enlace");
    fs.mkdirSync(repo);
    fs.symlinkSync(repo, link, dirLinkType());

    assert.equal(normalizeDir(`${link}/`), normalizeDir(repo));
    assert.equal(isSameDir(link, repo), true);

    const lower = path.join(dir, "repo");
    if (fs.existsSync(lower)) {
      // Case-insensitive filesystem: `repo` is the same directory as `Repo`.
      assert.equal(normalizeDir(lower), normalizeDir(repo));
      assert.equal(isSameDir(lower, repo), true);
    } else {
      fs.mkdirSync(lower);
      assert.equal(isSameDir(lower, repo), false);
    }

    const other = path.join(dir, "Otra");
    fs.mkdirSync(other);
    assert.equal(isSameDir(other, repo), false);

    const nfc = path.join(dir, "caf\u00e9");
    const nfd = path.join(dir, "cafe\u0301");
    fs.mkdirSync(nfc);
    if (fs.existsSync(nfd)) {
      assert.equal(normalizeDir(nfd), normalizeDir(nfc));
      assert.equal(isSameDir(nfd, nfc), true);
    }

    // Foreign-platform paths keep their lexical normalization.
    assert.equal(normalizeDir("C:\\Users\\Dev\\Events\\", "win32"), "c:/users/dev/events");
  });
});

test("[v013][queue] normalizeRepoFilePath y findFileCollision detectan symlinks, mayúsculas y NFC/NFD del disco", async () => {
  await withTempDir(async (dir) => {
    const repo = path.join(dir, "Repo");
    const src = path.join(repo, "src");
    const indexFile = path.join(src, "index.ts");
    await fs.promises.mkdir(src, { recursive: true });
    await fs.promises.writeFile(indexFile, "export {};\n", "utf8");
    const link = path.join(dir, "enlace");
    await fs.promises.symlink(repo, link, dirLinkType());

    assert.equal(
      normalizeRepoFilePath(path.join(link, "src", "index.ts")),
      normalizeRepoFilePath(indexFile),
    );
    assert.equal(
      normalizeRepoFilePath("src/index.ts", link),
      normalizeRepoFilePath("src/index.ts", repo),
    );

    const target = makeThread({ id: "thr_target", directory: repo, touchedFiles: [] });
    const sibling = makeThread({
      id: "thr_sibling",
      directory: link,
      touchedFiles: [path.join(link, "src", "index.ts")],
    });
    const collision = findFileCollision(target, "src/index.ts", [sibling]);
    assert.equal(collision?.id, "thr_sibling");

    const otherDir = path.join(dir, "Otra");
    await fs.promises.mkdir(otherDir, { recursive: true });
    const otherSibling = makeThread({
      id: "thr_other",
      directory: otherDir,
      touchedFiles: [path.join(otherDir, "src", "index.ts")],
    });
    assert.equal(findFileCollision(target, "src/index.ts", [otherSibling]), undefined);

    const lowerFile = path.join(dir, "repo", "src", "index.ts");
    if (fs.existsSync(lowerFile)) {
      const caseSibling = makeThread({
        id: "thr_case",
        directory: path.join(dir, "repo"),
        touchedFiles: [lowerFile],
      });
      assert.equal(findFileCollision(target, "src/index.ts", [caseSibling])?.id, "thr_case");
    }

    const nfcName = "caf\u00e9.ts";
    const nfdName = "cafe\u0301.ts";
    const nfcFile = path.join(src, nfcName);
    await fs.promises.writeFile(nfcFile, "export {};\n", "utf8");
    const nfdFile = path.join(src, nfdName);
    if (fs.existsSync(nfdFile)) {
      const unicodeSibling = makeThread({
        id: "thr_unicode",
        directory: repo,
        touchedFiles: [nfdFile],
      });
      assert.equal(
        findFileCollision(target, path.join("src", nfcName), [unicodeSibling])?.id,
        "thr_unicode",
      );
    }
  });
});

test("[v013][security] resolveSafeArtifactPath canonicaliza antes del rechazo léxico", async () => {
  await withTempDir(async (dir) => {
    const projectDir = path.join(dir, "Repo");
    await fs.promises.mkdir(path.join(projectDir, "docs"), { recursive: true });
    await fs.promises.writeFile(path.join(projectDir, "docs", "plan.md"), "ok\n", "utf8");
    const alias = path.join(dir, "alias");
    await fs.promises.symlink(projectDir, alias, dirLinkType());

    const viaAlias = await resolveSafeArtifactPath(projectDir, path.join(alias, "docs", "plan.md"));
    assert.ok("resolvedPath" in viaAlias);
    assert.equal(
      viaAlias.resolvedPath,
      await fs.promises.realpath(path.join(projectDir, "docs", "plan.md")),
    );

    const lowerProject = path.join(dir, "repo");
    if (fs.existsSync(lowerProject)) {
      const viaCase = await resolveSafeArtifactPath(projectDir, path.join(lowerProject, "docs", "plan.md"));
      assert.ok("resolvedPath" in viaCase);
    }

    const outside = path.join(dir, "outside");
    await fs.promises.mkdir(outside, { recursive: true });
    const escapeLink = path.join(projectDir, "escape");
    await fs.promises.symlink(outside, escapeLink, dirLinkType());
    const escaped = await resolveSafeArtifactPath(projectDir, "escape/secret.txt");
    assert.ok("error" in escaped);
    assert.match(escaped.error, /symlink/i);
  });
});

test("[v013][security] redactSensitiveText cubre cabeceras, URLs, tokens y no tapa tipos ni contadores", () => {
  const sample = [
    "X-Api-Key: valor_falso_123",
    "Authorization: Basic dXNlcjpwYXNzZmFsc28=",
    "DB_PASS=valor_falso_db",
    "esquema://usuario_falso:clave_falsa@host.example.invalid/db",
    "Stripe: sk_live_FAKE1234567890",
    "GitLab: glpat-FAKE1234567890",
    "password: string",
    "max_tokens: 128",
    "Token GitHub: ghp_1234567890abcdefXYZ",
    'export SERVICE_API_KEY = "valor_falso_env"',
    "Auth: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
  ].join("\n");

  const out = redactSensitiveText(sample);
  for (const leaked of [
    "valor_falso_123",
    "dXNlcjpwYXNzZmFsc28=",
    "valor_falso_db",
    "usuario_falso",
    "clave_falsa",
    "sk_live_FAKE1234567890",
    "glpat-FAKE1234567890",
    "ghp_1234567890abcdefXYZ",
    "valor_falso_env",
    "eyJhbGciOiJIUzI1NiJ9.payload.sig",
  ]) {
    assert.equal(out.includes(leaked), false, `leaked ${leaked}: ${out}`);
  }
  assert.ok(out.includes("X-Api-Key: [REDACTED]"));
  assert.ok(out.includes("Authorization: [REDACTED]"));
  assert.ok(out.includes("DB_PASS=[REDACTED]"));
  assert.ok(out.includes("password: string"));
  assert.ok(out.includes("max_tokens: 128"));
});

test("[v013][security] redactSensitiveText es lineal ante entradas largas", () => {
  const long = `${"a".repeat(60_000)} ${"B".repeat(60_000)}: ${"c".repeat(60_000)}`;
  const longKeyword = `password${"a".repeat(60_000)}`;
  const longValue = `api_key: ${"x".repeat(60_000)}`;
  const started = Date.now();
  const out = redactSensitiveText(long);
  const keywordOut = redactSensitiveText(longKeyword);
  const valueOut = redactSensitiveText(longValue);
  const elapsed = Date.now() - started;
  assert.equal(out.length, long.length);
  assert.equal(keywordOut, longKeyword);
  assert.ok(valueOut.includes("api_key: [REDACTED]"));
  assert.ok(elapsed < 1500, `redaction took ${elapsed}ms`);
});
