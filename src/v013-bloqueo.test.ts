import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const lockModule = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "store-lock.ts"),
).href;

// Each worker keeps planting locks owned by a dead process, so every round makes
// several processes race to retire the same stale lock.
const WORKER_SOURCE = `
import fs from "node:fs";
import os from "node:os";
import { acquireFileLock } from ${JSON.stringify(lockModule)};
const [file, rounds] = [process.argv[2], Number(process.argv[3])];
let overlaps = 0;
for (let i = 0; i < rounds; i += 1) {
  if (i % 2 === 0) {
    const dead = { pid: 2 ** 30, createdAt: Date.now(), host: os.hostname(), token: "dead" };
    try { fs.writeFileSync(file + ".lock", JSON.stringify(dead), { flag: "wx" }); } catch {}
  }
  const release = await acquireFileLock(file, { acquireTimeoutMs: 60_000, retryBaseMs: 1 });
  const marker = file + ".inside";
  try { fs.writeFileSync(marker, "", { flag: "wx" }); } catch { overlaps += 1; }
  await new Promise((resolve) => setTimeout(resolve, 1));
  fs.rmSync(marker, { force: true });
  await release();
}
console.log(overlaps);
`;

test("[v013] retirar bloqueos caducados desde varios procesos nunca deja entrar a dos a la vez", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loom-lock-race-"));
  try {
    const worker = path.join(dir, "worker.mts");
    await fs.writeFile(worker, WORKER_SOURCE, "utf8");
    const state = path.join(dir, "state.json");
    const runs = await Promise.all(
      Array.from({ length: 6 }, () =>
        execFileAsync(process.execPath, ["--experimental-strip-types", worker, state, "150"]),
      ),
    );
    assert.deepEqual(runs.map((run) => run.stdout.trim()), ["0", "0", "0", "0", "0", "0"]);
    const leftovers = (await fs.readdir(dir)).filter((name) => name.startsWith("state.json"));
    assert.deepEqual(leftovers, [], "no deben quedar archivos de bloqueo sueltos");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
