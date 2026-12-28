import type { Plugin } from "@opencode/plugin";
import { quoteWorkerData, redactSensitiveText } from "./security.ts";
import { readString } from "./server-helpers.ts";
import type { ProjectStore } from "./store.ts";

type ToolTransform = Pick<Plugin.Context["tool"], "transform">["transform"];

export type MemoryToolEditor = Parameters<Parameters<ToolTransform>[0]>[0];

export function registerMemoryTools(editor: MemoryToolEditor, store: ProjectStore): void {
  editor.add({
    name: "project_memory_read",
    description:
      "Read the full shared project memory entries. The injected context only shows a truncated summary per entry.",
    input: {
      type: "object",
      properties: {
        key: { type: "string", description: "Optional entry key to read only that entry" },
      },
      additionalProperties: false,
    },
    execute: async (rawInput, context) => {
      const project = await store.findProjectBySession(context.sessionID);
      if (!project) return { content: "Current session does not belong to a project." };
      const key = readString(rawInput, "key")?.trim();
      const entries = key
        ? project.memory.filter((entry) => entry.key === key)
        : project.memory;
      if (key && entries.length === 0) {
        return { content: `Memory entry "${key}" not found.` };
      }
      return {
        content: JSON.stringify(
          {
            projectID: project.id,
            memory: entries.map((entry) => ({
              key: quoteWorkerData(redactSensitiveText(entry.key)),
              content: quoteWorkerData(redactSensitiveText(entry.content)),
              updatedAt: entry.updatedAt,
            })),
          },
          null,
          2,
        ),
      };
    },
  });
}
