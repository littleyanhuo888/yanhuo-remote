function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function globToRegex(pattern: string): RegExp {
  const escaped = escapeRegex(pattern).replace(/\*/g, ".*").replace(/\\\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function hookPatternMatches(pattern: string, toolName: string): boolean {
  if (!pattern) return false;
  if (pattern === "*") return true;
  if (!pattern.includes("*") && !pattern.includes("?")) return pattern === toolName;
  return globToRegex(pattern).test(toolName);
}

export function hookMatcherMatches(matcher: string | string[] | undefined, toolName: string | undefined): boolean {
  if (matcher === undefined) return true;
  if (!toolName) return false;
  const patterns = Array.isArray(matcher) ? matcher : [matcher];
  return patterns.some((pattern) => hookPatternMatches(pattern, toolName));
}
