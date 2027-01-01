/** Cross-platform absolute-path helpers for host paths (the host may be Windows or POSIX). */

export function isWindowsAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

export function normalizeAbsolutePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  const windows = isWindowsAbsolutePath(trimmed);
  let end = trimmed.length;
  while (end > 1 && (trimmed[end - 1] === '/' || trimmed[end - 1] === '\\')) {
    // Preserve the filesystem root (`/`, `C:\`, UNC prefix as best effort).
    if (windows && end <= 3) break;
    end -= 1;
  }
  return trimmed.slice(0, end);
}

export function separatorForPath(path: string): '\\' | '/' {
  return isWindowsAbsolutePath(path) ? '\\' : '/';
}

export function joinHostPath(base: string, name: string): string {
  const normalized = normalizeAbsolutePath(base);
  const separator = separatorForPath(normalized);
  if (!normalized) return name;
  if (normalized.endsWith('/') || normalized.endsWith('\\')) return `${normalized}${name}`;
  return `${normalized}${separator}${name}`;
}

export function parentHostPath(path: string): string | null {
  const normalized = normalizeAbsolutePath(path);
  if (!normalized) return null;
  const windows = isWindowsAbsolutePath(normalized);
  const slash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (slash < 0) return null;
  if (windows && slash <= 2) {
    return normalized.length > 3 ? normalized.slice(0, 3) : null;
  }
  if (!windows && slash === 0) {
    return normalized.length > 1 ? '/' : null;
  }
  if (slash === 0) return null;
  const parent = normalized.slice(0, slash);
  return parent || null;
}

function compareKey(path: string, windows: boolean): string {
  const unified = path.replace(/\\/g, '/');
  return windows ? unified.toLowerCase() : unified;
}

/** Relative path when `path` is inside `root`; null otherwise. */
export function relativeHostPath(path: string, root: string): string | null {
  const child = normalizeAbsolutePath(path);
  const base = normalizeAbsolutePath(root);
  if (!child || !base) return null;
  const windows = isWindowsAbsolutePath(base);
  const childKey = compareKey(child, windows);
  const baseKey = compareKey(base, windows);
  if (childKey === baseKey) return '';
  const prefix = baseKey.endsWith('/') ? baseKey : `${baseKey}/`;
  if (!childKey.startsWith(prefix)) return null;
  return child.slice(prefix.length);
}

export function isHostPathWithin(path: string, root: string): boolean {
  return relativeHostPath(path, root) !== null;
}

/** Breadcrumb labels beneath the workspace root; outside paths fall back to the leaf name. */
export function workspaceRelativeSegments(path: string, root: string): string[] {
  const relative = relativeHostPath(path, root);
  if (relative === null) {
    const normalized = normalizeAbsolutePath(path);
    const leaf = normalized.split(/[\\/]/).filter(Boolean).at(-1);
    return leaf ? [leaf] : [normalized];
  }
  if (!relative) return [];
  return relative.split(/[\\/]/).filter(Boolean);
}

export function childPathFromSegments(root: string, segments: readonly string[], depth: number): string {
  let current = normalizeAbsolutePath(root);
  for (const segment of segments.slice(0, depth)) {
    current = joinHostPath(current, segment);
  }
  return current;
}

/** Composer reference used by the file browser: repo-relative when possible, absolute otherwise. */
export function pathReferenceFor(path: string, root: string): string {
  const relative = relativeHostPath(path, root);
  const reference = relative ? relative.replace(/\\/g, '/') : path;
  return `@${reference}`;
}
