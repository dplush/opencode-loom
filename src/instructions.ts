export const MAX_PROJECT_INSTRUCTIONS_CHARS = 16000;

export interface InstructionsCheck {
  readonly ok: boolean;
  readonly value: string;
  readonly length: number;
  readonly error?: string;
}

function formatThousands(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

export function formatInstructionsLimitError(length: number): string {
  return `Las instrucciones permanentes ocupan ${formatThousands(length)} caracteres y superan el máximo de ${formatThousands(MAX_PROJECT_INSTRUCTIONS_CHARS)}.`;
}

export function checkProjectInstructions(raw: string | undefined): InstructionsCheck {
  const value = raw?.trim() ?? "";
  const length = value.length;
  if (length > MAX_PROJECT_INSTRUCTIONS_CHARS) {
    return { ok: false, value, length, error: formatInstructionsLimitError(length) };
  }
  return { ok: true, value, length };
}

export function appendInstructionsWithinLimit(base: string, addition: string): string {
  const current = base.trim();
  const extra = addition.trim();
  if (!extra) return current;
  if (!current) return extra.slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS);
  const separator = "\n\n";
  const available = MAX_PROJECT_INSTRUCTIONS_CHARS - current.length - separator.length;
  if (available <= 0) return current;
  if (extra.length <= available) return `${current}${separator}${extra}`;
  if (available === 1) return `${current}${separator}…`;
  return `${current}${separator}${extra.slice(0, available - 1)}…`;
}
