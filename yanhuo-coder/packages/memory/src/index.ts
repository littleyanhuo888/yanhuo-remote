import crypto from "node:crypto";
import path from "node:path";
import {
  ensureSecureDirectory,
  nowIso,
  readJsonFile,
  redactSecrets,
  truncate,
  withFileTransactionLock,
  writeJsonAtomic,
} from "../../shared/src/index";

export interface ProjectMemory {
  facts: string[];
  decisions: string[];
  preferences: string[];
  updatedAt: string;
}

export interface MemoryFile {
  version: 1;
  userPreferences: string[];
  projects: Record<string, ProjectMemory>;
  sessionSummaries: Record<string, { summary: string; updatedAt: string }>;
}

export function emptyMemoryFile(): MemoryFile {
  return { version: 1, userPreferences: [], projects: {}, sessionSummaries: {} };
}

function cleanEntry(value: string): string {
  return truncate(String(redactSecrets(value) ?? value).trim(), 2000);
}

function uniquePush(list: string[], value: string, max = 100): string[] {
  const cleaned = cleanEntry(value);
  if (!cleaned) return list;
  return [cleaned, ...list.filter((item) => item !== cleaned)].slice(0, max);
}

export function projectKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  const normalized = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

export class MemoryStore {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  load(): MemoryFile {
    const value = readJsonFile<MemoryFile>(this.file);
    if (!value || value.version !== 1 || typeof value !== "object") return emptyMemoryFile();
    return {
      version: 1,
      userPreferences: Array.isArray(value.userPreferences) ? value.userPreferences.map(cleanEntry).filter(Boolean) : [],
      projects: value.projects && typeof value.projects === "object" ? value.projects : {},
      sessionSummaries: value.sessionSummaries && typeof value.sessionSummaries === "object" ? value.sessionSummaries : {},
    };
  }

  private write(memory: MemoryFile): void {
    ensureSecureDirectory(path.dirname(this.file));
    writeJsonAtomic(this.file, memory, { mode: 0o600 });
  }

  private update<T>(operation: (memory: MemoryFile) => T): T {
    ensureSecureDirectory(path.dirname(this.file));
    return withFileTransactionLock(this.file, () => {
      const memory = this.load();
      const result = operation(memory);
      this.write(memory);
      return result;
    });
  }

  save(memory: MemoryFile): void {
    ensureSecureDirectory(path.dirname(this.file));
    withFileTransactionLock(this.file, () => this.write(memory));
  }

  project(cwd: string): ProjectMemory {
    const memory = this.load();
    return memory.projects[projectKey(cwd)] ?? { facts: [], decisions: [], preferences: [], updatedAt: nowIso() };
  }

  rememberProject(cwd: string, kind: "fact" | "decision" | "preference", value: string): void {
    this.update((memory) => {
      const key = projectKey(cwd);
      const project = memory.projects[key] ?? { facts: [], decisions: [], preferences: [], updatedAt: nowIso() };
      if (kind === "fact") project.facts = uniquePush(project.facts, value);
      if (kind === "decision") project.decisions = uniquePush(project.decisions, value);
      if (kind === "preference") project.preferences = uniquePush(project.preferences, value);
      project.updatedAt = nowIso();
      memory.projects[key] = project;
    });
  }

  forgetProject(cwd: string, kind: "fact" | "decision" | "preference", value: string): boolean {
    return this.update((memory) => {
      const key = projectKey(cwd);
      const project = memory.projects[key];
      if (!project) return false;
      const field = kind === "fact" ? "facts" : kind === "decision" ? "decisions" : "preferences";
      const before = project[field].length;
      project[field] = project[field].filter((item) => item !== cleanEntry(value));
      project.updatedAt = nowIso();
      return project[field].length !== before;
    });
  }

  rememberUserPreference(value: string): void {
    this.update((memory) => {
      memory.userPreferences = uniquePush(memory.userPreferences, value);
    });
  }

  forgetUserPreference(value: string): boolean {
    return this.update((memory) => {
      const before = memory.userPreferences.length;
      memory.userPreferences = memory.userPreferences.filter((item) => item !== cleanEntry(value));
      return memory.userPreferences.length !== before;
    });
  }

  recordSessionSummary(sessionId: string, summary: string): void {
    this.update((memory) => {
      memory.sessionSummaries[sessionId] = { summary: cleanEntry(summary), updatedAt: nowIso() };
      const entries = Object.entries(memory.sessionSummaries).sort(([, a], [, b]) => b.updatedAt.localeCompare(a.updatedAt));
      memory.sessionSummaries = Object.fromEntries(entries.slice(0, 300));
    });
  }

  formatForPrompt(cwd: string): string {
    const memory = this.load();
    const project = memory.projects[projectKey(cwd)];
    const rows: string[] = [];
    if (memory.userPreferences.length) rows.push(`User preferences:\n${memory.userPreferences.slice(0, 12).map((item) => `- ${item}`).join("\n")}`);
    if (project) {
      if (project.facts.length) rows.push(`Project facts:\n${project.facts.slice(0, 12).map((item) => `- ${item}`).join("\n")}`);
      if (project.decisions.length) rows.push(`Project decisions:\n${project.decisions.slice(0, 12).map((item) => `- ${item}`).join("\n")}`);
      if (project.preferences.length) rows.push(`Project preferences:\n${project.preferences.slice(0, 12).map((item) => `- ${item}`).join("\n")}`);
    }
    return rows.join("\n\n");
  }
}
