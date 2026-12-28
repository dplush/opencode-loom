// Pure Mission Control body mode selection (no Rune dependencies).

export interface MissionControlBodyInput {
  readonly overview: unknown | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export type MissionControlBodyMode = "error-only" | "loading" | "content";

export function missionControlBodyMode(state: MissionControlBodyInput): MissionControlBodyMode {
  if (state.error && !state.overview) return "error-only";
  if (state.loading && !state.overview) return "loading";
  return "content";
}
