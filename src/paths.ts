import fs from "node:fs";
import path from "node:path";

function looksLikeWindowsPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

/**
 * Resolves `target` to the path the filesystem really uses, so that spellings which
 * differ only in symlinks or (on case-insensitive volumes) letter case compare equal.
 * The filesystem decides case sensitivity; nothing is lower-cased here.
 *
 * Missing trailing segments are kept as written below the deepest existing ancestor.
 * Paths that do not belong to the running platform, and relative paths, cannot be
 * resolved here and are returned trimmed but otherwise untouched.
 */
export function canonicalPath(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = target.trim();
  if (!trimmed) return "";
  if (platform !== process.platform) return trimmed;
  if (looksLikeWindowsPath(trimmed) !== (platform === "win32")) return trimmed;
  if (!path.isAbsolute(trimmed)) return trimmed;

  // Only APFS/HFS+ treat NFC and NFD names as the same file; elsewhere they are distinct.
  const finish = (value: string): string =>
    platform === "darwin" ? value.normalize("NFC") : value;

  const absolute = path.resolve(trimmed);
  const missing: string[] = [];
  let cursor = absolute;
  while (true) {
    try {
      return finish(path.join(fs.realpathSync.native(cursor), ...missing));
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return finish(absolute);
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}
