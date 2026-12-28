import assert from "node:assert/strict";
import test from "node:test";
import {
  effortOptions,
  joinModelRef,
  keepEffort,
  mergeCatalog,
  modelOptions,
  providerOptions,
  splitModelRef,
  type CatalogModel,
} from "../gui/model-options.ts";

const CATALOG: CatalogModel[] = [
  { providerId: "xai", modelId: "grok", name: "Grok", providerName: "xAI" },
  { providerId: "deepseek", modelId: "pro", name: "V4 Pro", providerName: "DeepSeek" },
  { providerId: "deepseek", modelId: "flash", name: "V4.1 Flash", providerName: "DeepSeek" },
  { providerId: "local", modelId: "org/coder", name: "" },
];

test("[model-options] la referencia se separa y se recompone sin perder nada", () => {
  for (const ref of ["deepseek/flash", "deepseek/flash#high", "local/org/coder#max"]) {
    const parts = splitModelRef(` ${ref} `);
    assert.equal(joinModelRef(parts.providerId, parts.modelId, parts.effort), ref);
  }
  assert.deepEqual(splitModelRef("local/org/coder"), { providerId: "local", modelId: "org/coder", effort: "" });
  assert.deepEqual(splitModelRef(""), { providerId: "", modelId: "", effort: "" });
  assert.equal(joinModelRef("", "", "high"), "", "sin proveedor vuelve al predeterminado");
});

test("[model-options] el servidor manda sobre la lista de la ventana", () => {
  const merged = mergeCatalog(
    [
      { providerId: "xai", modelId: "grok", name: "Grok viejo", providerName: "xAI", free: true },
      { providerId: "gone", modelId: "old", name: "Old" },
    ],
    [
      { providerId: "xai", modelId: "grok", name: "Grok" },
      { providerId: "opencode-go", modelId: "flash", name: "Flash", providerName: "OpenCode Go" },
      { providerId: "opencode", modelId: "hy-free", name: "" },
    ],
  );
  assert.deepEqual(merged, [
    { providerId: "xai", modelId: "grok", name: "Grok", providerName: "xAI", free: true },
    { providerId: "opencode-go", modelId: "flash", name: "Flash", providerName: "OpenCode Go", free: false },
    { providerId: "opencode", modelId: "hy-free", name: "", providerName: "opencode", free: true },
  ]);
  assert.deepEqual(mergeCatalog(CATALOG, []), CATALOG, "sin respuesta del servidor vale la de la ventana");
});

test("[model-options] cada proveedor sale una vez, con Predeterminado primero", () => {
  assert.deepEqual(providerOptions(CATALOG, "xai", "Predeterminado"), [
    { value: "", label: "Predeterminado" },
    { value: "deepseek", label: "DeepSeek" },
    { value: "local", label: "local" },
    { value: "xai", label: "xAI" },
  ]);
});

test("[model-options] solo salen los modelos del proveedor y uno retirado sigue visible", () => {
  assert.deepEqual(
    modelOptions(CATALOG, "deepseek", "pro").map((option) => option.value),
    ["pro", "flash"],
  );
  assert.deepEqual(modelOptions(CATALOG, "local", "org/coder"), [{ value: "org/coder", label: "org/coder" }]);
  assert.deepEqual(modelOptions(CATALOG, "xai", "grok-old")[0], {
    value: "grok-old",
    label: "grok-old (no disponible)",
  });
  assert.equal(providerOptions(CATALOG, "gone", "Predeterminado")[1]?.label, "gone (no disponible)");
});

test("[model-options] el esfuerzo solo se conserva si el modelo nuevo lo admite", () => {
  assert.equal(keepEffort("high", ["low", "high"]), "high");
  assert.equal(keepEffort("xhigh", ["low", "high"]), "");
  assert.equal(keepEffort("high", undefined), "");
  assert.equal(keepEffort("", [""]), "");
  assert.deepEqual(effortOptions(["low", "turbo"], "low"), [
    { value: "", label: "Predeterminado" },
    { value: "low", label: "Bajo" },
    { value: "turbo", label: "turbo" },
  ]);
});
