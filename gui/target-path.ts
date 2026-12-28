// Pure target-path resolution for context links (no Rune dependencies).

interface ParsedPath {
  readonly root: string;
  readonly segments: string[];
}

function parseBase(baseDir: string, sep: string): ParsedPath {
  if (baseDir.startsWith("\\\\")) {
    const parts = baseDir.slice(2).split(/[\\/]+/).filter((part) => part.length > 0);
    const server = parts[0] ?? "";
    const share = parts[1] ?? "";
    return {
      root: `\\\\${server}${share ? `${sep}${share}` : ""}`,
      segments: parts.slice(2),
    };
  }
  if (/^[A-Za-z]:/.test(baseDir)) {
    return {
      root: `${baseDir.slice(0, 2)}${sep}`,
      segments: baseDir.slice(3).split(/[\\/]+/).filter((part) => part.length > 0),
    };
  }
  if (baseDir.startsWith("/")) {
    return {
      root: "/",
      segments: baseDir.slice(1).split(/[\\/]+/).filter((part) => part.length > 0),
    };
  }
  return {
    root: "",
    segments: baseDir.split(/[\\/]+/).filter((part) => part.length > 0),
  };
}

function normalizeSegments(segments: string[], absolute: boolean): string[] {
  const result: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (result.length > 0 && result[result.length - 1] !== "..") {
        result.pop();
      } else if (!absolute) {
        result.push("..");
      }
      continue;
    }
    result.push(segment);
  }
  return result;
}

export function resolveTargetPath(target: string, baseDir: string): string {
  const trimmed = target.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\")
  ) {
    return trimmed;
  }
  const cleanBase = baseDir.trim().replace(/[\\/]+$/, "");
  if (!cleanBase) return trimmed;
  const sep = cleanBase.includes("\\") ? "\\" : "/";
  const base = parseBase(cleanBase, sep);
  const targetSegments = trimmed.split(/[\\/]+/);
  const segments = normalizeSegments([...base.segments, ...targetSegments], base.root.length > 0);
  if (base.root.length === 0) return segments.join(sep);
  const joined = segments.join(sep);
  if (!joined) return base.root;
  if (base.root.endsWith(sep) || base.root.endsWith("/") || base.root.endsWith("\\")) {
    return `${base.root}${joined}`;
  }
  return `${base.root}${sep}${joined}`;
}
