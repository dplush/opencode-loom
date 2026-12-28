import { anyObjectSchema, defineSchema } from "./rpc-schema-common.ts";

const projectOnlyInputSchema = defineSchema({
  type: "object",
  properties: {
    projectID: { type: "string" },
  },
  required: ["projectID"],
  additionalProperties: false,
});

const snapshotOutputSchema = defineSchema({
  type: "object",
  properties: {
    snapshot: anyObjectSchema,
  },
  required: ["snapshot"],
  additionalProperties: false,
});

const projectNotFoundErrorSchema = defineSchema({
  type: "object",
  properties: { projectID: { type: "string" } },
  required: ["projectID"],
  additionalProperties: false,
});

export const lifecycleMethodSchemas = defineSchema({
  archiveProject: {
    input: projectOnlyInputSchema,
    output: snapshotOutputSchema,
    errors: {
      not_found: projectNotFoundErrorSchema,
    },
  },
  unarchiveProject: {
    input: projectOnlyInputSchema,
    output: snapshotOutputSchema,
    errors: {
      not_found: projectNotFoundErrorSchema,
    },
  },
  getQuotaStatus: {
    input: {
      type: "object",
      properties: { force: { type: "boolean" } },
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: {
        configured: { type: "boolean" },
        refreshing: { type: "boolean" },
        error: { anyOf: [{ type: "string" }, { type: "null" }] },
        readAt: { anyOf: [{ type: "number" }, { type: "null" }] },
        providers: { type: "array", items: anyObjectSchema },
      },
      required: ["configured", "refreshing", "error", "readAt", "providers"],
      additionalProperties: false,
    },
  },
  restartCoordinator: {
    input: projectOnlyInputSchema,
    output: snapshotOutputSchema,
    errors: {
      not_found: projectNotFoundErrorSchema,
    },
  },
});
