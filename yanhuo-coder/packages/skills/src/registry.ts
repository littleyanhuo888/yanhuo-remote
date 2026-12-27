import fs from "node:fs/promises";
import path from "node:path";
import { firstBodyLine, parseMarkdownFrontmatter, parseSkillMarkdownMetadata } from "./frontmatter";
import type {
  LoadSkillContentOptions,
  LoadedSkill,
  SkillCatalogFormatOptions,
  SkillRootKind,
  SkillRootSpec,
  SkillScanOptions,
  SkillSource,
  SkillSummary,
} from "./types";

const DEFAULT_METADATA_BYTES = 64 * 1024;
const DEFAULT_CONTENT_BYTES = 256 * 1024;
const MAX_CONTENT_BYTES = 4 * 1024 * 1024;

interface ResolvedRoot {
  path: string;
  kind: SkillRootKind;
  source: SkillSource;
  priority: number;
}

interface SkillCandidate {
  filePath: string;
  fallbackName: string;
  root: ResolvedRoot;
  directRoot: boolean;
}

interface ReadCappedResult {
  text: string;
  truncated: boolean;
  bytes: number;
}

interface CachedSkillContent {
  fingerprint: string;
  maxBytes: number;
  loaded: LoadedSkill;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function insideRoot(root: string, target: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const rootKey = normalize(root);
  const targetKey = normalize(target);
  return rootKey === targetKey || targetKey.startsWith(`${rootKey.endsWith(path.sep) ? rootKey.slice(0, -1) : rootKey}${path.sep}`);
}

async function readTextFileCapped(filePath: string, maxBytes: number, containmentRoot?: string): Promise<ReadCappedResult | null> {
  let handle: fs.FileHandle | null = null;
  try {
    let realPath: string | null = null;
    if (containmentRoot) {
      const [root, lexical] = await Promise.all([fs.realpath(containmentRoot), fs.lstat(filePath)]);
      if (!lexical.isFile() || lexical.isSymbolicLink()) return null;
      realPath = await fs.realpath(filePath);
      if (!insideRoot(root, realPath)) return null;
    }
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const bytesToRead = Math.min(stat.size, maxBytes + 1);
    const buffer = Buffer.alloc(bytesToRead);
    let offset = 0;
    while (offset < bytesToRead) {
      const { bytesRead } = await handle.read(buffer, offset, bytesToRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (containmentRoot && realPath) {
      const [root, after, afterReal] = await Promise.all([fs.realpath(containmentRoot), fs.lstat(filePath), fs.realpath(filePath)]);
      if (!after.isFile() || after.isSymbolicLink() || afterReal !== realPath || !insideRoot(root, afterReal)) return null;
    }
    const truncated = stat.size > maxBytes;
    const effective = truncated ? buffer.subarray(0, Math.min(offset, maxBytes)) : buffer.subarray(0, offset);
    return {
      text: stripBom(effective.toString("utf8")),
      truncated,
      bytes: stat.size,
    };
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

function canonicalPathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function sanitizeSkillName(value: string): string | null {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[-_.]{2,}/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "");
  if (!normalized || normalized.length > 100) return null;
  return normalized;
}

function normalizeDescription(value: string): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length <= 240 ? collapsed : `${collapsed.slice(0, 239)}…`;
}

function clampBytes(value: number | undefined, fallback: number, maximum: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1024, Math.min(maximum, Math.floor(value ?? fallback)));
}

function defaultRoots(cwd: string, homeDir: string): ResolvedRoot[] {
  return [
    {
      path: path.join(homeDir, "skills"),
      kind: "user",
      source: "user",
      priority: 100,
    },
    {
      path: path.join(cwd, ".yanhuo-coder", "skills"),
      kind: "yanhuo-coder",
      source: "project",
      priority: 15,
    },
    {
      path: path.join(cwd, ".yanhuo", "skills"),
      kind: "yanhuo",
      source: "project",
      priority: 20,
    },
    {
      path: path.join(cwd, ".agents", "skills"),
      kind: "agents",
      source: "project",
      priority: 30,
    },
  ];
}

function resolveExtraRoot(input: string | SkillRootSpec): ResolvedRoot {
  if (typeof input === "string") {
    return { path: input, kind: "extra", source: "extra", priority: 40 };
  }
  return {
    path: input.path,
    kind: input.kind ?? "extra",
    source: input.source ?? "extra",
    priority: input.priority ?? 40,
  };
}

function dedupeRoots(roots: ResolvedRoot[]): ResolvedRoot[] {
  const seen = new Set<string>();
  const output: ResolvedRoot[] = [];
  for (const root of roots) {
    const resolved = { ...root, path: path.resolve(root.path) };
    const key = canonicalPathKey(resolved.path);
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(resolved);
  }
  return output;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function directoryEntries(root: string): Promise<Array<{ name: string; isDirectory: boolean }>> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const output: Array<{ name: string; isDirectory: boolean }> = [];
    for (const entry of entries) {
      let isDirectory = entry.isDirectory();
      if (!isDirectory && entry.isSymbolicLink()) {
        try {
          isDirectory = (await fs.stat(path.join(root, entry.name))).isDirectory();
        } catch {
          isDirectory = false;
        }
      }
      output.push({ name: entry.name, isDirectory });
    }
    output.sort((a, b) => a.name.localeCompare(b.name));
    return output;
  } catch {
    return [];
  }
}

async function discoverCandidates(root: ResolvedRoot, includeDirectRootSkill: boolean): Promise<SkillCandidate[]> {
  const candidates: SkillCandidate[] = [];
  if (includeDirectRootSkill) {
    const direct = path.join(root.path, "SKILL.md");
    if (await isFile(direct)) {
      candidates.push({
        filePath: direct,
        fallbackName: path.basename(root.path),
        root,
        directRoot: true,
      });
    }
  }
  for (const entry of await directoryEntries(root.path)) {
    if (!entry.isDirectory) continue;
    const filePath = path.join(root.path, entry.name, "SKILL.md");
    if (!(await isFile(filePath))) continue;
    candidates.push({
      filePath,
      fallbackName: entry.name,
      root,
      directRoot: false,
    });
  }
  return candidates;
}

function truncateCatalog(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n… [skill catalog truncated]";
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

function cloneSkill(skill: SkillSummary): SkillSummary {
  return { ...skill };
}

export class SkillRegistry {
  private readonly winners = new Map<string, SkillSummary>();
  private readonly allSkills: SkillSummary[] = [];
  private readonly contentCache = new Map<string, CachedSkillContent>();

  constructor(skills: SkillSummary[] = []) {
    for (const skill of skills) this.add(skill);
  }

  static async scan(options: SkillScanOptions): Promise<SkillRegistry> {
    const registry = new SkillRegistry();
    const maxMetadataBytes = clampBytes(options.maxMetadataBytes, DEFAULT_METADATA_BYTES, MAX_CONTENT_BYTES);
    const includeDirectRootSkill = options.includeDirectRootSkill !== false;
    const roots = dedupeRoots([...defaultRoots(options.cwd, options.homeDir), ...(options.extraRoots ?? []).map(resolveExtraRoot)]);

    for (const root of roots) {
      for (const candidate of await discoverCandidates(root, includeDirectRootSkill)) {
        const read = await readTextFileCapped(
          candidate.filePath,
          maxMetadataBytes,
          root.source === "project" ? options.cwd : undefined,
        );
        if (!read) continue;
        const metadata = parseSkillMarkdownMetadata(read.text);
        const fallback = sanitizeSkillName(candidate.fallbackName) ?? "skill";
        const name = sanitizeSkillName(metadata.name ?? "") ?? fallback;
        const body = parseMarkdownFrontmatter(read.text).body;
        const description = normalizeDescription(metadata.description ?? firstBodyLine(body));
        registry.add({
          key: name,
          name,
          description,
          path: candidate.filePath,
          root: root.path,
          source: root.source,
          rootKind: root.kind,
          priority: root.priority,
          directRoot: candidate.directRoot,
          shadowed: false,
        });
      }
    }
    return registry;
  }

  private add(input: SkillSummary): void {
    const skill = cloneSkill(input);
    const existing = this.winners.get(skill.key);
    if (!existing) {
      this.winners.set(skill.key, skill);
      this.allSkills.push(skill);
      return;
    }
    if (skill.priority < existing.priority) {
      existing.shadowed = true;
      this.winners.set(skill.key, skill);
      this.allSkills.push(skill);
      return;
    }
    skill.shadowed = true;
    this.allSkills.push(skill);
  }

  list(): SkillSummary[] {
    return [...this.winners.values()].map(cloneSkill).sort((a, b) => a.name.localeCompare(b.name));
  }

  listAll(): SkillSummary[] {
    return this.allSkills.map(cloneSkill).sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  }

  get(name: string): SkillSummary | undefined {
    const key = sanitizeSkillName(name) ?? name.trim().toLowerCase();
    const skill = this.winners.get(key);
    return skill ? cloneSkill(skill) : undefined;
  }

  getAll(name: string): SkillSummary[] {
    const key = sanitizeSkillName(name) ?? name.trim().toLowerCase();
    return this.allSkills.filter((skill) => skill.key === key).map(cloneSkill);
  }

  async loadContent(skillOrName: string | SkillSummary, options: LoadSkillContentOptions = {}): Promise<LoadedSkill | null> {
    const summary = typeof skillOrName === "string" ? this.get(skillOrName) : cloneSkill(skillOrName);
    if (!summary) return null;
    const maxBytes = clampBytes(options.maxBytes, DEFAULT_CONTENT_BYTES, MAX_CONTENT_BYTES);
    let stat;
    try {
      stat = await fs.stat(summary.path);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    const fingerprint = `${stat.mtimeMs}:${stat.size}`;
    const cacheKey = `${canonicalPathKey(summary.path)}:${maxBytes}`;
    const cached = this.contentCache.get(cacheKey);
    if (!options.refresh && cached && cached.fingerprint === fingerprint && cached.maxBytes >= maxBytes) {
      return {
        ...cached.loaded,
        summary: cloneSkill(summary),
      };
    }

    const projectRoot = summary.source === "project" ? path.dirname(path.dirname(summary.root)) : undefined;
    const read = await readTextFileCapped(summary.path, maxBytes, projectRoot);
    if (!read) return null;
    const frontmatter = parseMarkdownFrontmatter(read.text);
    const loaded: LoadedSkill = {
      summary: cloneSkill(summary),
      content: read.text,
      body: frontmatter.body,
      truncated: read.truncated,
      bytes: read.bytes,
      loadedAt: new Date().toISOString(),
    };
    this.contentCache.set(cacheKey, { fingerprint, maxBytes, loaded });
    return { ...loaded, summary: cloneSkill(summary) };
  }

  formatCatalog(options: SkillCatalogFormatOptions = {}): string {
    const maxChars = Math.max(512, Math.floor(options.maxChars ?? 6000));
    const rows = options.includeShadowed ? this.listAll() : this.list();
    if (rows.length === 0) return "";
    const lines = [
      "Available skills (names and descriptions only; load a skill before following its instructions):",
    ];
    for (const skill of rows) {
      const flags = [`source=${skill.source}`, `root=${skill.rootKind}`];
      if (skill.shadowed) flags.push("shadowed");
      const location = options.includePaths ? ` path=${JSON.stringify(skill.path)}` : "";
      const description = skill.description || "No description provided.";
      lines.push(`- ${skill.name} (${flags.join(", ")}): ${description}${location}`);
    }
    return truncateCatalog(lines.join("\n"), maxChars);
  }

  clearContentCache(): void {
    this.contentCache.clear();
  }
}

export async function scanSkills(options: SkillScanOptions): Promise<SkillRegistry> {
  return SkillRegistry.scan(options);
}
