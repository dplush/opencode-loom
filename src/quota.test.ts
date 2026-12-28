import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  describeForecast,
  forecastWindow,
  formatBalance,
  formatLeft,
  formatSpan,
  goProvider,
  ringWindows,
  windowTitle,
  type QuotaProviderView,
  type QuotaWindowView,
} from "../gui/quota-model.ts";
import { createQuotaService, parseQuotaSnapshot, QUOTA_MAX_AGE_MS, quotaWindowMinutes } from "./quota.ts";

const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 28, 19, 0).getTime();

const snapshot = (used = 45): string =>
  JSON.stringify({
    schema_version: 1,
    providers: [
      {
        provider_id: "claude",
        display_name: "Claude",
        status: "ok",
        official: false,
        stale: false,
        fetched_at: 1_798_481_536,
        balance_amount: null,
        windows: [
          { id: "5h", label: "Claude 5h", window: "5h", used_pct: used, resets_at: "2026-12-28T20:50:00+00:00" },
          { id: "roto", label: "Sin cifra", window: "5h", used_pct: null, resets_at: null },
        ],
      },
      { provider_id: "deepseek", display_name: "DeepSeek", status: "ok", balance_amount: 3.82, balance_currency: "USD", windows: [] },
      { provider_id: "roto", status: "unavailable", error_code: "timeout", windows: [] },
      { provider_id: "apagado", status: "disabled", windows: [] },
    ],
  });

const window = (over: Partial<QuotaWindowView> = {}): QuotaWindowView => ({
  id: "5h",
  label: "Claude 5h",
  minutes: 300,
  usedPct: 50,
  resetsAt: NOW + 2.5 * HOUR,
  ...over,
});

const provider = (windows: QuotaWindowView[]): QuotaProviderView => ({
  id: "claude",
  name: "Claude",
  available: true,
  official: true,
  stale: false,
  fetchedAt: null,
  balanceAmount: null,
  balanceCurrency: null,
  errorCode: null,
  windows,
});

test("[quota] una cifra ausente no se convierte en cuota llena y lo apagado no sale", () => {
  const providers = parseQuotaSnapshot(snapshot());
  assert.deepEqual(providers.map((item) => [item.id, item.available, item.windows.length]), [
    ["claude", true, 1],
    ["deepseek", true, 0],
    ["roto", false, 0],
  ]);
  assert.deepEqual(providers[0]?.windows[0], {
    id: "5h",
    label: "Claude 5h",
    minutes: 300,
    usedPct: 45,
    resetsAt: Date.parse("2026-12-28T20:50:00Z"),
  });
  assert.equal(providers[0]?.official, false);
  assert.equal(providers[1]?.balanceAmount, 3.82);
  assert.throws(() => parseQuotaSnapshot('{"schema_version":2,"providers":[]}'));
  assert.deepEqual(["5h", "7d", "weekly", "0h", "raro", undefined].map(quotaWindowMinutes), [300, 10_080, 10_080, null, null, null]);
});

async function withConfig(content: string | undefined, run: (configPath: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loom-quota-"));
  try {
    const configPath = path.join(dir, "loom-quota.json");
    if (content !== undefined) await fs.writeFile(configPath, content);
    await run(configPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("[quota] sin configuración válida no se ejecuta nada", async () => {
  for (const content of [undefined, "{", '{"command":["loom-meter"]}', '{"command":[]}', `{"command":[${JSON.stringify(process.execPath)},1]}`]) {
    await withConfig(content, async (configPath) => {
      let runs = 0;
      const service = createQuotaService({
        nowMs: () => NOW,
        signal: new AbortController().signal,
        configPath,
        run: async () => {
          runs += 1;
          return snapshot();
        },
      });
      assert.equal((await service.read(true)).configured, false, content);
      assert.equal(runs, 0, content);
    });
  }
});

test("[quota] responde al momento, lee una vez por plazo y un fallo conserva la última lectura", async () => {
  await withConfig(JSON.stringify({ command: [process.execPath, "snapshot"] }), async (configPath) => {
    let now = NOW;
    let runs = 0;
    let fail = false;
    const service = createQuotaService({
      nowMs: () => now,
      signal: new AbortController().signal,
      configPath,
      run: async (command) => {
        runs += 1;
        assert.deepEqual(command, [process.execPath, "snapshot"]);
        if (fail) throw new Error("secreto en la salida");
        return snapshot();
      },
    });
    const first = await service.read(false);
    assert.equal(first.refreshing, true);
    assert.equal(first.readAt, null);
    await service.settled();
    now += QUOTA_MAX_AGE_MS - 1;
    const second = await service.read(false);
    assert.equal(runs, 1);
    assert.equal(second.readAt, NOW);
    assert.equal(second.providers.length, 3);

    fail = true;
    await service.read(true);
    await service.settled();
    const failed = await service.read(true);
    assert.equal(runs, 2, "pulsar Actualizar seguido no relanza el medidor");
    assert.equal(failed.error, "No se pudieron leer las cuotas");
    assert.equal(failed.providers.length, 3);
  });
});

test("[quota] ejecuta el comando real sin shell", async () => {
  const script = `process.stdout.write(${JSON.stringify(snapshot(12))})`;
  await withConfig(JSON.stringify({ command: [process.execPath, "-e", script] }), async (configPath) => {
    const service = createQuotaService({ nowMs: () => NOW, signal: new AbortController().signal, configPath });
    await service.read(false);
    await service.settled();
    const status = await service.read(false);
    assert.equal(status.error, null);
    assert.equal(status.providers[0]?.windows[0]?.usedPct, 12);
  });
});

test("[quota] rojo solo si el ritmo agota la cuota antes del reinicio", () => {
  // Half the window gone with 60 % used: it ends 25 minutes before the reset.
  const fast = forecastWindow(window({ usedPct: 60 }), NOW);
  assert.equal(fast.level, "danger");
  assert.equal(fast.runsOutAt, NOW - 2.5 * HOUR + (2.5 * HOUR * 100) / 60);
  assert.deepEqual(forecastWindow(window({ usedPct: 45 }), NOW).level, "warn");
  assert.deepEqual(forecastWindow(window({ usedPct: 20 }), NOW).level, "ok");
  // Too early to project a pace.
  assert.equal(forecastWindow(window({ usedPct: 20, resetsAt: NOW + 4.8 * HOUR }), NOW).level, "ok");
  assert.equal(forecastWindow(window({ usedPct: 100 }), NOW).level, "danger");
});

test("[quota] un dato antiguo no suaviza el ritmo ni promete una hora pasada", () => {
  const measuredAt = NOW - 0.5 * HOUR;
  assert.equal(forecastWindow(window({ usedPct: 45 }), NOW, measuredAt).level, "danger");
  assert.equal(forecastWindow(window({ usedPct: 45 }), NOW, NOW + HOUR).level, "warn", "un reloj adelantado no cuenta");
  const spent = forecastWindow(window({ usedPct: 98 }), NOW, measuredAt);
  assert.equal(describeForecast(spent, NOW), "Se reinicia 21:30 (en 2 h 30 min). Está a punto de agotarse");
});

test("[quota] pasada la hora de reinicio la cuota vuelve a estar llena", () => {
  const forecast = forecastWindow(window({ usedPct: 98, resetsAt: NOW }), NOW);
  assert.deepEqual(forecast, { left: 100, level: "ok", runsOutAt: null, resetsAt: null });
  assert.equal(describeForecast(forecast, NOW), "Sin reinicio pendiente");
});

test("[quota] el anillo de fuera es el corto y el de dentro el semanal del plan", () => {
  const weekly = window({ id: "7d", label: "Claude 7d", minutes: 10_080 });
  const fable = window({ id: "fable", label: "Claude Fable 7d", minutes: 10_080 });
  const claude = provider([weekly, window(), fable]);
  assert.deepEqual(ringWindows(claude).map((item) => item.id), ["5h", "7d"]);
  assert.deepEqual(claude.windows.map((item) => windowTitle(claude, item)), ["Semanal", "5 horas", "Fable · Semanal"]);
});

test("[quota] OpenCode Go enseña por dentro el más justo entre semana y mes", () => {
  const meter = (percent: number) => ({ percent, resetsAt: NOW + HOUR });
  const byMonth = goProvider(meter(10), meter(20), meter(80), NOW);
  assert.deepEqual(ringWindows(byMonth).map((item) => item.id), ["5h", "monthly"]);
  const byWeek = goProvider(meter(10), meter(60), meter(30), NOW);
  assert.deepEqual(ringWindows(byWeek).map((item) => item.id), ["5h", "weekly"]);
  assert.deepEqual(byWeek.windows.map((item) => windowTitle(byWeek, item)), ["5 horas", "Semanal", "Mensual"]);
});

test("[quota] los textos no redondean a favor", () => {
  assert.deepEqual([formatLeft(1.38), formatLeft(0.4), formatLeft(0), formatLeft(99.9)], ["1 %", "<1 %", "0 %", "99 %"]);
  assert.equal(formatBalance(3.82, "USD"), "3,82 $");
  assert.deepEqual([formatSpan(HOUR), formatSpan(2.5 * HOUR), formatSpan(93 * HOUR)], ["1 h", "2 h 30 min", "3 d 21 h"]);
  assert.equal(
    describeForecast(forecastWindow(window({ usedPct: 60 }), NOW), NOW),
    "Se reinicia 21:30 (en 2 h 30 min). A este ritmo se agota 20:40",
  );
});
