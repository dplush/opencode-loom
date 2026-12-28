import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalPath } from "./paths.ts";
import { acquireFileLock, StoreLockTimeoutError } from "./store-lock.ts";
import { normalizeStoreKey, ProjectStore } from "./store.ts";
import type { ProjectRecord, ThreadRecord } from "./types.ts";

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: "proj_1",
    name: "Alpha",
    goal: "Coordinar hilos",
    directory: "C:\\Repos\\Alpha",
    coordinatorSessionID: "ses_coord_1",
    instructions: "",
    pinned: false,
    paused: false,
    contextItems: [],
    memory: [],
    artifacts: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: "thr_1",
    projectID: "proj_1",
    sessionID: "ses_worker_1",
    title: "Worker",
    goal: "Implementar",
    status: "working",
    subtitle: "inicio",
    directory: "C:\\Repos\\Alpha",
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

async function withTempDir(prefix: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function lockPathFor(filePath: string): string {
  return `${canonicalPath(path.resolve(filePath))}.lock`;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof StoreLockTimeoutError && error.code === "STORE_LOCK_TIMEOUT";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  assert.ok(await predicate(), "condición no alcanzada antes del plazo");
}

test("v0.13 estado: mutación ligera no pisa cambios durables de otro proceso y reaplica en orden", async () => {
  await withTempDir("loom-v013-soft-merge-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const a = new ProjectStore(filePath);
    const b = new ProjectStore(filePath);
    await a.saveProject(makeProject());
    await a.saveThread(makeThread({ id: "thr_1", verifyAttempts: 0 }));

    const first = await a.mutateThreadSoft(
      "thr_1",
      (current) => ({
        ...current,
        subtitle: `${current.subtitle}-a`,
        touchedFiles: ["src/a.ts"],
        verifyAttempts: (current.verifyAttempts ?? 0) + 1,
      }),
      100_000,
    );
    assert.ok(first);
    assert.equal(first.subtitle, "inicio-a");
    assert.equal((await a.getThread("thr_1"))?.subtitle, "inicio-a");
    assert.equal((await new ProjectStore(filePath).getThread("thr_1"))?.subtitle, "inicio");

    await a.mutateThreadSoft(
      "thr_1",
      (current) => ({
        ...current,
        subtitle: `${current.subtitle}-b`,
        verifyAttempts: (current.verifyAttempts ?? 0) + 1,
      }),
      100_000,
    );
    const durable = await b.mutateThread("thr_1", (current) => ({
      ...current,
      status: "waiting_on_you",
      rateLimitedUntil: 77_777,
      lastError: "límite del proveedor",
    }));
    assert.ok(durable);
    assert.equal(durable.status, "waiting_on_you");

    await a.flush();
    const fresh = await new ProjectStore(filePath).getThread("thr_1");
    assert.ok(fresh);
    assert.equal(fresh.status, "waiting_on_you");
    assert.equal(fresh.rateLimitedUntil, 77_777);
    assert.equal(fresh.lastError, "límite del proveedor");
    assert.equal(fresh.subtitle, "inicio-a-b");
    assert.deepEqual(fresh.touchedFiles, ["src/a.ts"]);
    assert.equal(fresh.verifyAttempts, 2);
  });
});

test("v0.13 estado: updater ligero se reaplica sobre un contador durable más nuevo", async () => {
  await withTempDir("loom-v013-soft-counter-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const a = new ProjectStore(filePath);
    const b = new ProjectStore(filePath);
    await a.saveProject(makeProject());
    await a.saveThread(makeThread({ id: "thr_1", verifyAttempts: 0 }));

    await a.mutateThreadSoft(
      "thr_1",
      (current) => ({ ...current, verifyAttempts: (current.verifyAttempts ?? 0) + 1 }),
      100_000,
    );
    await a.mutateThreadSoft(
      "thr_1",
      (current) => ({ ...current, verifyAttempts: (current.verifyAttempts ?? 0) + 1 }),
      100_000,
    );
    const durable = await b.mutateThread("thr_1", (current) => ({
      ...current,
      status: "waiting_on_you",
      verifyAttempts: (current.verifyAttempts ?? 0) + 5,
    }));
    assert.ok(durable);
    assert.equal(durable.verifyAttempts, 5);

    await a.flush();
    const fresh = await new ProjectStore(filePath).getThread("thr_1");
    assert.ok(fresh);
    assert.equal(fresh.status, "waiting_on_you");
    assert.equal(fresh.verifyAttempts, 7);
  });
});

test("v0.13 estado: volcado fallido conserva pendientes en orden y reprograma el temporizador", async () => {
  await withTempDir("loom-v013-soft-retry-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const store = new ProjectStore(filePath, {
      lock: { acquireTimeoutMs: 60, retryBaseMs: 5 },
    });
    await store.saveProject(makeProject());
    await store.saveThread(makeThread({ id: "thr_1" }));

    const release = await acquireFileLock(filePath);
    try {
      await store.mutateThreadSoft(
        "thr_1",
        (current) => ({ ...current, subtitle: `${current.subtitle}1` }),
        20,
      );
      await store.mutateThreadSoft(
        "thr_1",
        (current) => ({ ...current, subtitle: `${current.subtitle}2` }),
        20,
      );
      await sleep(250);
      assert.equal((await store.getThread("thr_1"))?.subtitle, "inicio12");
      assert.equal((await new ProjectStore(filePath).getThread("thr_1"))?.subtitle, "inicio");
    } finally {
      await release();
    }

    await waitFor(async () => {
      const fresh = await new ProjectStore(filePath).getThread("thr_1");
      return fresh?.subtitle === "inicio12";
    }, 2500);
    const fresh = await new ProjectStore(filePath).getThread("thr_1");
    assert.equal(fresh?.subtitle, "inicio12");
  });
});

test("v0.13 estado: timeout de bloqueo lanza error tipado sin escribir y conserva pendientes ligeros", async () => {
  await withTempDir("loom-v013-timeout-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const store = new ProjectStore(filePath, {
      lock: { acquireTimeoutMs: 80, retryBaseMs: 10 },
    });
    await store.saveProject(makeProject());
    await store.saveThread(makeThread({ id: "thr_1" }));

    const release = await acquireFileLock(filePath);
    try {
      const before = await fs.readFile(filePath, "utf8");
      await store.mutateThreadSoft(
        "thr_1",
        (current) => ({ ...current, subtitle: "ligero-1" }),
        100_000,
      );
      await store.mutateThreadSoft(
        "thr_1",
        (current) => ({ ...current, subtitle: `${current.subtitle}-2` }),
        100_000,
      );

      const started = Date.now();
      await assert.rejects(
        () => store.mutateThread("thr_1", (current) => ({ ...current, subtitle: "durable" })),
        isTimeoutError,
      );
      assert.ok(Date.now() - started < 1500, "el plazo no debe tardar los 5 s por defecto");
      assert.equal(await fs.readFile(filePath, "utf8"), before);
      assert.equal((await store.getThread("thr_1"))?.subtitle, "ligero-1-2");
    } finally {
      await release();
    }

    await store.flush();
    const fresh = await new ProjectStore(filePath).getThread("thr_1");
    assert.equal(fresh?.subtitle, "ligero-1-2");
  });
});

test("v0.13 estado: acquireFileLock directo lanza error tipado al agotar el plazo y no toca el lock ajeno", async () => {
  await withTempDir("loom-v013-lock-timeout-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const lockPath = lockPathFor(filePath);
    const release = await acquireFileLock(filePath);
    const original = await fs.readFile(lockPath, "utf8");
    try {
      const started = Date.now();
      await assert.rejects(
        () => acquireFileLock(filePath, { acquireTimeoutMs: 100, retryBaseMs: 10 }),
        isTimeoutError,
      );
      assert.ok(Date.now() - started < 1500);
      assert.equal(await fs.readFile(lockPath, "utf8"), original);
    } finally {
      await release();
    }
    await assert.rejects(fs.access(lockPath));
  });
});

test("v0.13 estado: el release solo borra el lock si coincide su token único", async () => {
  await withTempDir("loom-v013-token-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const lockPath = lockPathFor(filePath);
    const release = await acquireFileLock(filePath);
    const firstRaw = await fs.readFile(lockPath, "utf8");
    const firstParsed: unknown = JSON.parse(firstRaw);
    assert.ok(typeof firstParsed === "object" && firstParsed !== null);
    const firstToken = Reflect.get(firstParsed, "token");
    assert.equal(typeof firstToken, "string");
    await release();
    await assert.rejects(fs.access(lockPath));

    const release2 = await acquireFileLock(filePath);
    const secondRaw = await fs.readFile(lockPath, "utf8");
    const secondParsed: unknown = JSON.parse(secondRaw);
    assert.ok(typeof secondParsed === "object" && secondParsed !== null);
    const secondToken = Reflect.get(secondParsed, "token");
    assert.equal(typeof secondToken, "string");
    assert.notEqual(secondToken, firstToken);

    const stranger = JSON.stringify({
      pid: process.pid,
      createdAt: Date.now(),
      host: os.hostname(),
      token: "token-ajeno",
    });
    await fs.writeFile(lockPath, stranger, "utf8");
    await release2();
    assert.equal(await fs.readFile(lockPath, "utf8"), stranger);
    await fs.rm(lockPath, { force: true });
  });
});

test("v0.13 estado: no se roba un lock vivo del mismo host por edad; sí por TTL remoto o reutilización de PID", async () => {
  await withTempDir("loom-v013-stale-", async (dir) => {
    const filePath = path.join(dir, "state.json");
    const lockPath = lockPathFor(filePath);

    const liveSameHost = JSON.stringify({
      pid: process.pid,
      createdAt: Date.now() - 60_000,
      host: os.hostname(),
      token: "vivo-mismo-host",
    });
    await fs.writeFile(lockPath, liveSameHost, "utf8");
    const started = Date.now();
    await assert.rejects(
      () => acquireFileLock(filePath, { acquireTimeoutMs: 120, retryBaseMs: 10 }),
      isTimeoutError,
    );
    assert.ok(Date.now() - started < 1500);
    assert.equal(await fs.readFile(lockPath, "utf8"), liveSameHost);

    const remoteOld = JSON.stringify({
      pid: 999_999_999,
      createdAt: Date.now() - 60_000,
      host: "otro-equipo",
      token: "remoto",
    });
    await fs.writeFile(lockPath, remoteOld, "utf8");
    const releaseRemote = await acquireFileLock(filePath, {
      acquireTimeoutMs: 500,
      retryBaseMs: 10,
    });
    await releaseRemote();
    await assert.rejects(fs.access(lockPath));

    const reusedPid = JSON.stringify({
      pid: process.pid,
      createdAt: Date.now() - 5_000,
      host: os.hostname(),
      token: "posible-reuso",
    });
    await fs.writeFile(lockPath, reusedPid, "utf8");
    const releaseReuse = await acquireFileLock(filePath, {
      acquireTimeoutMs: 500,
      retryBaseMs: 10,
      ttlMs: 100_000,
      localMaxAgeMs: 100,
    });
    await releaseReuse();
    await assert.rejects(fs.access(lockPath));
  });
});

test(
  "v0.13 estado: el plazo se respeta aunque un lock caducado no pueda retirarse",
  { skip: process.platform === "win32" },
  async () => {
    await withTempDir("loom-v013-deadline-", async (dir) => {
      const filePath = path.join(dir, "state.json");
      const lockPath = lockPathFor(filePath);
      await fs.writeFile(
        lockPath,
        JSON.stringify({
          pid: 999_999_999,
          createdAt: Date.now() - 60_000,
          host: os.hostname(),
          token: "muerto",
        }),
        "utf8",
      );
      const realDir = path.dirname(lockPath);
      await fs.chmod(realDir, 0o555);
      try {
        const started = Date.now();
        await assert.rejects(
          () => acquireFileLock(filePath, { acquireTimeoutMs: 120, retryBaseMs: 10 }),
          isTimeoutError,
        );
        assert.ok(Date.now() - started < 1500);
      } finally {
        await fs.chmod(realDir, 0o755);
        await fs.rm(lockPath, { force: true });
      }
    });
  },
);

test("v0.13 estado: normalizeStoreKey y el lock usan canonicalPath para alias de directorio", async () => {
  await withTempDir("loom-v013-canonical-", async (dir) => {
    const realDir = path.join(dir, "Real");
    const linkDir = path.join(dir, "link");
    await fs.mkdir(realDir);
    await fs.symlink(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    const realFile = path.join(realDir, "state.json");
    const linkFile = path.join(linkDir, "state.json");
    assert.equal(normalizeStoreKey(linkFile), normalizeStoreKey(realFile));
    const canonical = canonicalPath(path.resolve(linkFile));
    assert.equal(
      normalizeStoreKey(linkFile),
      process.platform === "win32" ? canonical.toLowerCase() : canonical,
    );

    const storeReal = new ProjectStore(realFile);
    const storeLink = new ProjectStore(linkFile);
    await storeReal.saveProject(makeProject());
    await storeReal.saveThread(makeThread({ id: "thr_1", verifyAttempts: 0 }));

    const release = await acquireFileLock(realFile);
    try {
      await assert.rejects(
        () => acquireFileLock(linkFile, { acquireTimeoutMs: 100, retryBaseMs: 10 }),
        isTimeoutError,
      );
    } finally {
      await release();
    }

    for (let i = 0; i < 12; i += 1) {
      await Promise.all([
        storeReal.mutateThread("thr_1", (current) => ({
          ...current,
          verifyAttempts: (current.verifyAttempts ?? 0) + 1,
        })),
        storeLink.mutateThread("thr_1", (current) => ({
          ...current,
          verifyAttempts: (current.verifyAttempts ?? 0) + 1,
        })),
      ]);
    }
    const fresh = await new ProjectStore(realFile).getThread("thr_1");
    assert.equal(fresh?.verifyAttempts, 24);
  });
});

test("v0.13 estado: varios procesos Node reales incrementan el mismo hilo con soft y durable mezclados", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const storeUrl = pathToFileURL(path.join(repoRoot, "src", "store.ts")).href;

  await withTempDir("loom-v013-procs-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    const readyPath = path.join(dir, "ready.txt");
    const store = new ProjectStore(statePath);
    await store.saveProject(makeProject());
    await store.saveThread(makeThread({ id: "thr_counter", verifyAttempts: 0, subtitle: "inicio" }));

    const workerSource = `import { ProjectStore } from ${JSON.stringify(storeUrl)};
import fs from "node:fs/promises";
const statePath = process.argv[2];
const prefix = process.argv[3];
const iterations = Number(process.argv[4] ?? "10");
const readyPath = process.argv[5];
const workerCount = Number(process.argv[6] ?? "4");
await fs.appendFile(readyPath, prefix + "\\n");
for (let i = 0; i < 1000; i += 1) {
  const content = await fs.readFile(readyPath, "utf8");
  if (content.split("\\n").filter(Boolean).length >= workerCount) break;
  await new Promise((resolve) => setTimeout(resolve, 5));
}
const store = new ProjectStore(statePath);
for (let i = 0; i < iterations; i += 1) {
  if (i % 2 === 0) {
    await store.mutateThreadSoft("thr_counter", (current) => ({
      ...current,
      verifyAttempts: (current.verifyAttempts ?? 0) + 1,
      subtitle: current.subtitle + "s",
    }), 15);
  } else {
    await store.mutateThread("thr_counter", (current) => ({
      ...current,
      verifyAttempts: (current.verifyAttempts ?? 0) + 1,
      subtitle: current.subtitle + "d",
    }));
  }
  await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 4)));
}
await store.flush();
console.log(JSON.stringify({ prefix }));
`;
    const workerPath = path.join(dir, "worker.ts");
    await fs.writeFile(workerPath, workerSource, "utf8");

    const workerCount = 4;
    const iterations = 10;
    const runWorker = (prefix: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            workerPath,
            statePath,
            prefix,
            String(iterations),
            readyPath,
            String(workerCount),
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let err = "";
        child.stderr.on("data", (chunk) => {
          err += String(chunk);
        });
        child.on("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker ${prefix} exit ${code}: ${err}`));
        });
      });

    await Promise.all([
      runWorker("a"),
      runWorker("b"),
      runWorker("c"),
      runWorker("d"),
    ]);

    const finalStore = new ProjectStore(statePath);
    const finalThread = await finalStore.getThread("thr_counter");
    assert.ok(finalThread);
    const total = workerCount * iterations;
    const softTotal = workerCount * (iterations / 2);
    const durableTotal = workerCount * (iterations / 2);
    assert.equal(finalThread.verifyAttempts, total);
    assert.equal(finalThread.subtitle.split("s").length - 1, softTotal);
    assert.equal(finalThread.subtitle.split("d").length - 1, durableTotal);

    const leftovers = (await fs.readdir(dir)).filter(
      (name) => name.endsWith(".lock") || name.endsWith(".tmp") || name.includes(".lock."),
    );
    assert.deepEqual(leftovers, []);
  });
});
