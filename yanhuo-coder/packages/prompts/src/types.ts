export interface PromptMemoryInput {
  summary?: string;
  facts?: string[];
}

export type PromptMemory = string | PromptMemoryInput;

export interface PromptBuilderInput {
  cwd: string;
  homeDir: string;
  rolePrompt?: string;
  subagentSummary?: string;
  memory?: PromptMemory;
  userInstructions?: string;
  workspaceInstructions?: string;
  skillsCatalog?: string;
}

export interface PromptBuilderOptions {
  includeDefaultPrompt?: boolean;
  userInstructionFiles?: string[];
  workspaceInstructionFiles?: string[];
  maxAgentFiles?: number;
  maxInstructionFileChars?: number;
  maxUserInstructionsChars?: number;
  maxProjectInstructionsChars?: number;
  maxWorkspaceInstructionsChars?: number;
  maxSkillsCatalogChars?: number;
  maxMemoryChars?: number;
  maxRolePromptChars?: number;
  maxSubagentSummaryChars?: number;
  maxTotalChars?: number;
  includeSkills?: boolean;
  skillCatalogProvider?: (input: PromptBuilderInput) => Promise<string | null | undefined>;
}

export interface PromptSourceFile {
  path: string;
  content: string;
  truncated: boolean;
  bytes: number;
}

export interface PromptBuildDiagnostics {
  userInstructionFiles: string[];
  workspaceInstructionFiles: string[];
  agentFiles: string[];
  missingFilesAreIgnored: boolean;
  totalChars: number;
  truncatedForTotalBudget: boolean;
}

export interface BuiltSystemPrompt {
  prompt: string;
  diagnostics: PromptBuildDiagnostics;
}
