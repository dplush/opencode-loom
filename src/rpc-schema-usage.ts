import { defineSchema, emptyInputSchema } from "./rpc-schema-common.ts";

const totalsSchema = defineSchema({
  type: "object",
  properties: {
    inputTokens: { type: "number" },
    outputTokens: { type: "number" },
    reasoningTokens: { type: "number" },
    cacheReadTokens: { type: "number" },
    cacheWriteTokens: { type: "number" },
    totalTokens: { type: "number" },
    chargedUsd: { type: "number" },
    equivalentUsd: { type: "number" },
    messages: { type: "number" },
  },
  required: [
    "inputTokens",
    "outputTokens",
    "reasoningTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "totalTokens",
    "chargedUsd",
    "equivalentUsd",
    "messages",
  ],
  additionalProperties: false,
});

const rowSchema = defineSchema({
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    inputTokens: { type: "number" },
    outputTokens: { type: "number" },
    reasoningTokens: { type: "number" },
    cacheReadTokens: { type: "number" },
    cacheWriteTokens: { type: "number" },
    totalTokens: { type: "number" },
    chargedUsd: { type: "number" },
    equivalentUsd: { type: "number" },
    messages: { type: "number" },
  },
  required: [
    "id",
    "label",
    "inputTokens",
    "outputTokens",
    "reasoningTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "totalTokens",
    "chargedUsd",
    "equivalentUsd",
    "messages",
  ],
  additionalProperties: false,
});

const windowSchema = defineSchema({
  type: "object",
  properties: {
    totals: totalsSchema,
    models: { type: "array", items: rowSchema },
    projects: { type: "array", items: rowSchema },
    threads: { type: "array", items: rowSchema },
  },
  required: ["totals", "models", "projects", "threads"],
  additionalProperties: false,
});

const freeLimitSchema = defineSchema({
  type: "object",
  properties: {
    modelID: { type: "string" },
    until: { type: "number" },
  },
  required: ["modelID", "until"],
  additionalProperties: false,
});

export const usageMethodSchemas = defineSchema({
  getUsageBreakdown: {
    input: emptyInputSchema,
    output: {
      type: "object",
      properties: {
        today: { type: "string" },
        sinceDay: { type: "string" },
        freeLimits: { type: "array", items: freeLimitSchema },
        windows: {
          type: "object",
          properties: {
            today: windowSchema,
            days7: windowSchema,
            days30: windowSchema,
          },
          required: ["today", "days7", "days30"],
          additionalProperties: false,
        },
      },
      required: ["today", "sinceDay", "freeLimits", "windows"],
      additionalProperties: false,
    },
  },
});
