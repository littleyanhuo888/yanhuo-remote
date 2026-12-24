import crypto from "node:crypto";

export function encodeMcpNamePart(value: string): string {
  let output = "";
  for (const char of value.trim()) {
    if (/^[A-Za-z0-9-]$/.test(char)) output += char;
    else if (char === "_") output += "__";
    else output += `_x${char.codePointAt(0)?.toString(16) ?? "0"}_`;
  }
  return output || "_";
}

export function makeMcpToolName(serverName: string, toolName: string, maxLength = 64): string {
  const full = `mcp__${encodeMcpNamePart(serverName)}__${encodeMcpNamePart(toolName)}`;
  const limit = Math.max(24, Math.floor(maxLength));
  if (full.length <= limit) return full;
  const digest = crypto.createHash("sha256").update(full).digest("hex").slice(0, 10);
  return `${full.slice(0, limit - 11)}_${digest}`;
}
