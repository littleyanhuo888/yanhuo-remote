import fs from "node:fs";
import path from "node:path";
import { pathWithin, realpathSafe } from "../../shared/src/index";

export interface WorkspacePathAssessment {
  inputPath: string;
  absolutePath: string;
  canonicalPath: string;
  insideWorkspace: boolean;
  exists: boolean;
  unresolvableSymlink: boolean;
  sensitive: boolean;
  sensitiveReason?: string;
}

function lexicalExists(value: string): boolean {
  try {
    fs.lstatSync(value);
    return true;
  } catch {
    return false;
  }
}

function nearestExisting(value: string): { ancestor: string; missing: string[] } {
  let cursor = value;
  const missing: string[] = [];
  while (!lexicalExists(cursor)) {
    missing.push(path.basename(cursor));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { ancestor: cursor, missing: missing.reverse() };
}

export function canonicalDirectory(cwd: string): string {
  if (!cwd || cwd.includes("\0")) throw new Error("permission workspace cwd is invalid");
  const resolved = path.resolve(cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`working directory does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) throw new Error(`working directory is not a directory: ${cwd}`);
  const real = realpathSafe(resolved);
  if (!real) throw new Error(`could not resolve working directory realpath: ${cwd}`);
  return real;
}

export function assessWorkspacePath(workspaceRoot: string, inputPath: string): WorkspacePathAssessment {
  if (!inputPath || inputPath.includes("\0")) {
    return {
      inputPath,
      absolutePath: workspaceRoot,
      canonicalPath: workspaceRoot,
      insideWorkspace: false,
      exists: false,
      unresolvableSymlink: false,
      sensitive: false,
      sensitiveReason: "invalid empty or null-containing path",
    };
  }
  const absolutePath = path.resolve(workspaceRoot, inputPath);
  const { ancestor, missing } = nearestExisting(absolutePath);
  const realAncestor = realpathSafe(ancestor);
  let canonicalPath = absolutePath;
  let insideWorkspace = false;
  let unresolvableSymlink = false;
  if (realAncestor) {
    canonicalPath = missing.length > 0 ? path.join(realAncestor, ...missing) : realAncestor;
    insideWorkspace = pathWithin(workspaceRoot, canonicalPath);
  } else {
    unresolvableSymlink = true;
  }
  const sensitiveReason = sensitivePathReason(canonicalPath);
  return {
    inputPath,
    absolutePath,
    canonicalPath,
    insideWorkspace,
    exists: lexicalExists(absolutePath),
    unresolvableSymlink,
    sensitive: sensitiveReason !== null,
    ...(sensitiveReason ? { sensitiveReason } : {}),
  };
}

export function isPathInsideWorkspace(workspaceRoot: string, inputPath: string): boolean {
  return assessWorkspacePath(workspaceRoot, inputPath).insideWorkspace;
}

export function isPathOutsideWorkspace(workspaceRoot: string, inputPath: string): boolean {
  return !isPathInsideWorkspace(workspaceRoot, inputPath);
}

const SENSITIVE_EXACT_NAMES = new Set([
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".dockerconfigjson",
  "id_rsa",
  "id_rsa.pub",
  "id_dsa",
  "id_dsa.pub",
  "id_ecdsa",
  "id_ecdsa.pub",
  "id_ed25519",
  "id_ed25519.pub",
  "credentials",
  "credentials.json",
  "credential",
  "kubeconfig",
  "terraform.tfvars",
  "terraform.tfvars.json",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".kdbx",
  ".keystore",
  ".jks",
  ".asc",
  ".ppk",
]);

const SENSITIVE_WORD = /(^|[._-])(password|passwd|secret|secrets|token|tokens|credential|credentials|apikey|api_key|private_key|client_secret)([._-]|$)/;

export function sensitivePathReason(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  const basename = segments[segments.length - 1] ?? normalized;
  const extension = path.posix.extname(basename);

  if (basename === ".env" || (basename.startsWith(".env.") && !/\.(example|sample|template|dist)$/.test(basename))) {
    return "dotenv file";
  }
  if (SENSITIVE_EXACT_NAMES.has(basename)) return `sensitive filename ${basename}`;
  if (SENSITIVE_EXTENSIONS.has(extension)) return `sensitive key/certificate extension ${extension}`;
  if (segments.includes(".ssh")) return "SSH configuration or key path";
  if (segments.includes(".gnupg")) return "GnuPG key material path";
  if (segments.includes(".aws") && (basename === "credentials" || basename === "config")) return "AWS credential/config file";
  if (segments.includes(".kube")) return "Kubernetes credential/config path";
  if (segments.includes(".docker") && basename === "config.json") return "Docker credential/config file";
  if (SENSITIVE_WORD.test(basename)) return "filename contains a credential-related word";
  return null;
}

export function isSensitivePath(filePath: string): boolean {
  return sensitivePathReason(filePath) !== null;
}
