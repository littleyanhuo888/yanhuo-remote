import { inspectUnifiedPatch } from "../../shared/src/index";
import type { PermissionAction } from "./types";

const READ_TOOLS = new Set([
  "read_file",
  "list_directory",
  "list_dir",
  "glob",
  "glob_files",
  "grep",
  "grep_files",
  "git_inspect",
  "todo",
  "todo_write",
]);

export function classifyToolAction(toolName: string, input: Record<string, unknown> = {}): PermissionAction {
  const name = toolName.trim().toLowerCase();
  if (!name) return "sensitive";
  if (name === "ask_user") return "ask_user";
  if (READ_TOOLS.has(name)) return "read";
  if (name === "run_command" || name === "shell" || name === "exec" || name === "execute_command") return "command";
  if (name === "write_file" || name === "create_file") return "write";
  if (name === "edit_file" || name === "apply_patch" || name === "patch_file") {
    if (name === "apply_patch" && typeof input.patch === "string") {
      const inspected = inspectUnifiedPatch(input.patch);
      if (inspected.invalid) return "sensitive";
      if (inspected.hasDelete) return "delete";
    }
    return "edit";
  }
  if (name === "delete_file" || name === "remove_file" || name === "delete" || name === "rm") return "delete";
  if (/subagent|delegate_agent|spawn_agent|create_agent/.test(name)) return "subagent";
  if (/^(web_|browser_|http_|fetch|url_|network_|search_web|web_search)/.test(name)) return "network";
  if (name.includes("network") || name.includes("fetch")) return "network";
  return "sensitive";
}
