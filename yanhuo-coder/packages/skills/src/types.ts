export type SkillSource = "user" | "project" | "extra";
export type SkillRootKind = "user" | "yanhuo-coder" | "yanhuo" | "agents" | "extra";

export interface SkillRootSpec {
  path: string;
  kind?: SkillRootKind;
  source?: SkillSource;
  priority?: number;
}

export interface SkillScanOptions {
  cwd: string;
  homeDir: string;
  extraRoots?: Array<string | SkillRootSpec>;
  maxMetadataBytes?: number;
  includeDirectRootSkill?: boolean;
}

export interface SkillSummary {
  key: string;
  name: string;
  description: string;
  path: string;
  root: string;
  source: SkillSource;
  rootKind: SkillRootKind;
  priority: number;
  directRoot: boolean;
  shadowed: boolean;
}

export interface LoadedSkill {
  summary: SkillSummary;
  content: string;
  body: string;
  truncated: boolean;
  bytes: number;
  loadedAt: string;
}

export interface LoadSkillContentOptions {
  maxBytes?: number;
  refresh?: boolean;
}

export interface SkillCatalogFormatOptions {
  maxChars?: number;
  includePaths?: boolean;
  includeShadowed?: boolean;
}
