import { quoteWorkerData, redactSensitiveText } from "./security.ts";
import type { ProjectRecord } from "./types.ts";

export const CONTEXT_MEMORY_ENTRY_MAX_CHARS = 160;
export const CONTEXT_MEMORY_TRUNCATED_HINT =
  "- (Entradas truncadas en el contexto; usa `project_memory_read` para el contenido completo.)";

const INSTRUCTION_DUPLICATE_THRESHOLD = 0.8;
const SIGNIFICANT_WORD_PATTERN = /[\p{L}\p{N}]{4,}/gu;

function significantWordSet(text: string): Set<string> {
  const matches = text.toLowerCase().match(SIGNIFICANT_WORD_PATTERN);
  return new Set(matches ?? []);
}

/**
 * True when a memory entry mostly repeats what the project instructions already say.
 * Such entries add no information to every model call, so the context skips them.
 */
export function isMemoryEntryDuplicateOfInstructions(content: string, instructions: string): boolean {
  const trimmedInstructions = instructions.trim();
  if (!trimmedInstructions) return false;
  const entryWords = significantWordSet(content);
  if (entryWords.size < 2) return false;
  const instructionWords = significantWordSet(trimmedInstructions);
  if (instructionWords.size === 0) return false;
  let shared = 0;
  for (const word of entryWords) {
    if (instructionWords.has(word)) shared += 1;
  }
  return shared / entryWords.size >= INSTRUCTION_DUPLICATE_THRESHOLD;
}

export function normalizeMemoryLine(content: string): string {
  return content.replace(/\s+/g, " ").trim();
}

export function truncateMemoryForContext(content: string): string {
  const singleLine = normalizeMemoryLine(content);
  if (singleLine.length <= CONTEXT_MEMORY_ENTRY_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, CONTEXT_MEMORY_ENTRY_MAX_CHARS - 1)}…`;
}

/**
 * Renders the shared memory section for a context block, skipping empty entries
 * and entries that duplicate the project instructions, and capping each entry
 * to keep the per-call context budget bounded. Full entries stay available via
 * the `project_memory_read` tool.
 */
export function formatSharedMemoryLines(project: ProjectRecord, heading: string): string[] {
  const entries = project.memory.filter((entry) => {
    if (!entry.content.trim()) return false;
    return !isMemoryEntryDuplicateOfInstructions(entry.content, project.instructions);
  });
  if (entries.length === 0) return [];

  const lines: string[] = ["", heading];
  let truncated = false;
  for (const entry of entries) {
    const safeKey = redactSensitiveText(entry.key);
    const safeContent = redactSensitiveText(entry.content);
    const normalized = normalizeMemoryLine(safeContent);
    if (normalized.length > CONTEXT_MEMORY_ENTRY_MAX_CHARS) truncated = true;
    lines.push(`- ${quoteWorkerData(`**${safeKey}**: ${truncateMemoryForContext(safeContent)}`)}`);
  }
  if (truncated) lines.push(CONTEXT_MEMORY_TRUNCATED_HINT);
  return lines;
}
