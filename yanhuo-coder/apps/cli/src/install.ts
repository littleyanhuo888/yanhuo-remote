import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage, pathsEqual, resolveOsHomeDir } from "../../../packages/shared/src/index";

const PROFILE_MARKER_START = "# >>> yanhuo-coder >>>";
const PROFILE_MARKER_END = "# <<< yanhuo-coder <<<";

export function binaryNameForPlatform(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "yanhuo.exe" : "yanhuo";
}

export function hostBuildTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "win32") return "windows-x64";
  if (platform === "darwin") return arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  return arch === "arm64" ? "linux-arm64" : "linux-x64";
}

export function defaultInstallBinDir(platform: NodeJS.Platform = process.platform): string {
  return path.join(resolveOsHomeDir(), ".yanhuo-coder", "bin");
}

export function normalizePathEntry(entry: string, platform: NodeJS.Platform = process.platform): string {
  let cleaned = entry.trim().replace(/^"(.*)"$/, "$1");
  if (!cleaned) return "";
  cleaned = cleaned.replace(/[\\/]+$/, "");
  if (!cleaned && entry.trim().startsWith("/")) return "/";
  if (/^[A-Za-z]:$/.test(cleaned)) cleaned = `${cleaned}\\`;
  return platform === "win32" ? cleaned.replace(/\//g, "\\").toLowerCase() : cleaned;
}

export function appendPathEntry(
  existingPath: string,
  targetDir: string,
  delimiter: string = process.platform === "win32" ? ";" : ":",
  platform: NodeJS.Platform = process.platform,
): { value: string; changed: boolean } {
  const cleanedTarget = targetDir.trim().replace(/^"(.*)"$/, "$1").replace(/[\\/]+$/, "") || targetDir.trim();
  const normalizedTarget = normalizePathEntry(cleanedTarget, platform);
  if (!normalizedTarget) return { value: existingPath, changed: false };
  const parts = existingPath
    .split(delimiter)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.some((part) => normalizePathEntry(part, platform) === normalizedTarget)) {
    return { value: parts.join(delimiter), changed: false };
  }
  parts.push(cleanedTarget);
  return { value: parts.join(delimiter), changed: true };
}

export function removePathEntry(
  existingPath: string,
  targetDir: string,
  delimiter: string = process.platform === "win32" ? ";" : ":",
  platform: NodeJS.Platform = process.platform,
): { value: string; changed: boolean } {
  const normalizedTarget = normalizePathEntry(targetDir, platform);
  const parts = existingPath
    .split(delimiter)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const kept = parts.filter((part) => normalizePathEntry(part, platform) !== normalizedTarget);
  return { value: kept.join(delimiter), changed: kept.length !== parts.length };
}

export function detectUnixShellProfile(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = resolveOsHomeDir(),
): string {
  const shell = (env.SHELL ?? "").toLowerCase();
  if (shell.endsWith("/zsh") || shell === "zsh") return path.join(homeDir, ".zshrc");
  if (shell.endsWith("/bash") || shell === "bash") return path.join(homeDir, ".bashrc");
  return path.join(homeDir, ".profile");
}

function escapeShDoubleQuoted(value: string): string {
  return value.replace(/([\\"`$])/g, "\\$1");
}

export function updateUnixProfileContent(
  content: string,
  binDir: string,
  action: "add" | "remove",
): { content: string; changed: boolean } {
  const blockPattern = new RegExp(
    `\\r?\\n?${PROFILE_MARKER_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${PROFILE_MARKER_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\r?\\n?`,
    "g",
  );
  const withoutBlock = content.replace(blockPattern, (match) => (match.startsWith("\n") || match.startsWith("\r\n") ? "\n" : ""));
  if (action === "remove") {
    const cleaned = withoutBlock.replace(/\n{3,}/g, "\n\n");
    return { content: cleaned, changed: cleaned !== content };
  }
  const safeBin = escapeShDoubleQuoted(binDir);
  const block = [
    PROFILE_MARKER_START,
    `case ":\${PATH}:" in *:"${safeBin}":*) ;; *) export PATH="${safeBin}:\${PATH}" ;; esac`,
    PROFILE_MARKER_END,
  ].join("\n");
  const base = withoutBlock.replace(/\s*$/, "");
  const next = base ? `${base}\n\n${block}\n` : `${block}\n`;
  return { content: next, changed: next !== content };
}

export interface PathRegistrationResult {
  registered: boolean;
  paths: string[];
  defaultBinDir: string;
}

function envPathValue(env: Record<string, string | undefined>, platform: NodeJS.Platform): string {
  if (platform === "win32") return env.PATH ?? env.Path ?? env.path ?? "";
  return env.PATH ?? "";
}

export function detectPathRegistration(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): PathRegistrationResult {
  const defaultBinDir = defaultInstallBinDir(platform);
  const pathValue = envPathValue(env, platform);
  const delimiter = platform === "win32" ? ";" : ":";
  const candidates = platform === "win32" ? ["yanhuo.exe", "yanhuo.cmd"] : ["yanhuo"];
  const found: string[] = [];
  const seen = new Set<string>();

  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const fileName of candidates) {
      const candidate = path.join(dir, fileName);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        const key = platform === "win32" ? candidate.toLowerCase() : candidate;
        if (!seen.has(key)) {
          seen.add(key);
          found.push(candidate);
        }
      } catch {}
    }
  }
  return { registered: found.length > 0, paths: found, defaultBinDir };
}

function isCompiledStandaloneBinary(): boolean {
  const base = path.basename(process.execPath).toLowerCase();
  return base === "yanhuo" || base === "yanhuo.exe";
}

function findRepoRoot(): string | null {
  try {
    let cursor = path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 6; depth++) {
      if (fs.existsSync(path.join(cursor, "package.json")) && fs.existsSync(path.join(cursor, "dist"))) {
        return cursor;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  } catch {}
  return null;
}

export function resolveInstallSourceBinary(platform: NodeJS.Platform = process.platform): string | null {
  if (isCompiledStandaloneBinary() && fs.existsSync(process.execPath)) {
    return process.execPath;
  }
  const target = hostBuildTarget(platform, process.arch);
  const name = binaryNameForPlatform(platform);
  const roots = [findRepoRoot(), process.cwd()].filter((item): item is string => Boolean(item));
  for (const root of roots) {
    const candidate = path.join(root, "dist", target, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function detectWindowsUserPathRegistration(): PathRegistrationResult {
  const defaultBinDir = defaultInstallBinDir("win32");
  if (process.platform !== "win32") return { registered: false, paths: [], defaultBinDir };
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)",
    "if ($null -eq $key) { exit 0 }",
    "try {",
    "  $raw = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    "  if ($null -eq $raw) { exit 0 }",
    "  $parts = @($raw -split ';' | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_.Trim().Trim('\"')) } | Where-Object { $_ -ne '' })",
    "  Write-Output ($parts -join ';')",
    "} finally { $key.Dispose() }",
  ].join("\n");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 8000,
  });
  if (result.status !== 0 || result.error) return { registered: false, paths: [], defaultBinDir };
  return detectPathRegistration({ PATH: result.stdout.trim() }, "win32");
}

function updateWindowsUserPath(binDir: string, action: "add" | "remove"): { changed: boolean; detail: string } {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$target = $env:YANHUO_TARGET_BIN_DIR",
    "$action = $env:YANHUO_PATH_ACTION",
    "$norm = { param($p) ($p.Trim().Trim('\"').TrimEnd('\\','/') -replace '/', '\\').ToLowerInvariant() }",
    "$targetNorm = & $norm $target",
    "$targetExpandedNorm = & $norm ([Environment]::ExpandEnvironmentVariables($target))",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)",
    "if ($null -eq $key) { throw 'Cannot open HKCU\\Environment registry key for writing' }",
    "$changed = $false",
    "try {",
    "  $existing = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    "  if ($null -eq $existing) { $existing = '' }",
    "  $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString",
    "  try {",
    "    $currentKind = $key.GetValueKind('Path')",
    "    if ($currentKind -eq [Microsoft.Win32.RegistryValueKind]::String -or $currentKind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) { $kind = $currentKind }",
    "  } catch {}",
    "  $parts = @($existing -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })",
    "  $matchesTarget = { param($p) $n = & $norm $p; $ne = & $norm ([Environment]::ExpandEnvironmentVariables($p)); return ($n -eq $targetNorm -or $n -eq $targetExpandedNorm -or $ne -eq $targetNorm -or $ne -eq $targetExpandedNorm) }",
    "  $matched = $false",
    "  foreach ($p in $parts) { if (& $matchesTarget $p) { $matched = $true; break } }",
    "  if ($action -eq 'add' -and -not $matched) { $parts += $target; $changed = $true }",
    "  if ($action -eq 'remove' -and $matched) { $parts = @($parts | Where-Object { -not (& $matchesTarget $_) }); $changed = $true }",
    "  if ($changed) {",
    "    $next = ($parts -join ';')",
    "    $key.SetValue('Path', $next, $kind)",
    "  }",
    "} finally { $key.Dispose() }",
    "if ($changed) {",
    "  Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class YanhuoEnvBroadcast { [DllImport(\"user32.dll\", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult); }' -ErrorAction SilentlyContinue | Out-Null",
    "  $res = [UIntPtr]::Zero",
    "  [void][YanhuoEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 0x0002, 5000, [ref]$res)",
    "}",
    "Write-Output ($changed.ToString().ToLowerInvariant())",
  ].join("\n");

  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      YANHUO_TARGET_BIN_DIR: binDir,
      YANHUO_PATH_ACTION: action,
    },
    timeout: 15000,
  });
  if (result.status !== 0 || result.error) {
    throw new Error(`failed to update Windows User PATH: ${(result.stderr || errorMessage(result.error ?? "unknown error")).trim()}`);
  }
  const changed = result.stdout.trim().endsWith("true");
  return {
    changed,
    detail: changed
      ? action === "add"
        ? `added ${binDir} to User PATH (WM_SETTINGCHANGE broadcast sent)`
        : `removed ${binDir} from User PATH (WM_SETTINGCHANGE broadcast sent)`
      : action === "add"
        ? `${binDir} is already in User PATH`
        : `${binDir} was not in User PATH`,
  };
}

function updateUnixShellPath(binDir: string, action: "add" | "remove"): { changed: boolean; detail: string; profile: string } {
  const profile = detectUnixShellProfile();
  const existing = fs.existsSync(profile) ? fs.readFileSync(profile, "utf8") : "";
  const updated = updateUnixProfileContent(existing, binDir, action);
  if (updated.changed) {
    fs.mkdirSync(path.dirname(profile), { recursive: true });
    fs.writeFileSync(profile, updated.content, "utf8");
  }
  return {
    changed: updated.changed,
    profile,
    detail: updated.changed
      ? action === "add"
        ? `updated ${profile} to include ${binDir}`
        : `removed ${binDir} block from ${profile}`
      : action === "add"
        ? `${profile} already includes ${binDir}`
        : `${profile} had no yanhuo-coder PATH block`,
  };
}

export interface InstallActionOptions {
  binDir?: string;
  noPath?: boolean;
  dryRun?: boolean;
}

export interface InstallActionResult {
  action: "install" | "uninstall";
  ok: boolean;
  dryRun: boolean;
  source?: string | null;
  destination: string;
  binDir: string;
  copied?: boolean;
  removed?: boolean;
  pathUpdated: boolean;
  pathSkipped: boolean;
  pathDetail: string;
  profile?: string;
}

export function installBinary(options: InstallActionOptions = {}): InstallActionResult {
  const binDir = path.resolve(options.binDir?.trim() || defaultInstallBinDir());
  const destination = path.join(binDir, binaryNameForPlatform());
  const source = resolveInstallSourceBinary();
  if (!source) {
    throw new Error(
      `compiled binary not found for ${hostBuildTarget()}. Build it first with 'bun run build' or run scripts/install.${process.platform === "win32" ? "ps1" : "sh"}.`,
    );
  }
  const sameFile = pathsEqual(source, destination);
  const dryRun = Boolean(options.dryRun);
  const pathSkipped = Boolean(options.noPath);

  if (dryRun) {
    return {
      action: "install",
      ok: true,
      dryRun: true,
      source,
      destination,
      binDir,
      copied: !sameFile,
      pathUpdated: false,
      pathSkipped,
      pathDetail: pathSkipped
        ? "PATH registration skipped (--no-path)"
        : process.platform === "win32"
          ? `would ensure ${binDir} is in Windows User PATH and broadcast WM_SETTINGCHANGE`
          : `would ensure ${binDir} is exported in ${detectUnixShellProfile()}`,
      ...(process.platform === "win32" ? {} : { profile: detectUnixShellProfile() }),
    };
  }

  let copied = false;
  if (!sameFile) {
    fs.mkdirSync(binDir, { recursive: true });
    const temp = path.join(binDir, `.yanhuo-install-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`);
    try {
      fs.copyFileSync(source, temp);
      if (process.platform !== "win32") fs.chmodSync(temp, 0o755);
      fs.renameSync(temp, destination);
      copied = true;
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw new Error(`failed to install binary to ${destination}: ${errorMessage(error)}`);
    }
  }

  if (pathSkipped) {
    return {
      action: "install",
      ok: true,
      dryRun: false,
      source,
      destination,
      binDir,
      copied,
      pathUpdated: false,
      pathSkipped: true,
      pathDetail: "PATH registration skipped (--no-path)",
    };
  }

  if (process.platform === "win32") {
    const res = updateWindowsUserPath(binDir, "add");
    return {
      action: "install",
      ok: true,
      dryRun: false,
      source,
      destination,
      binDir,
      copied,
      pathUpdated: res.changed,
      pathSkipped: false,
      pathDetail: res.detail,
    };
  }

  const res = updateUnixShellPath(binDir, "add");
  return {
    action: "install",
    ok: true,
    dryRun: false,
    source,
    destination,
    binDir,
    copied,
    pathUpdated: res.changed,
    pathSkipped: false,
    pathDetail: res.detail,
    profile: res.profile,
  };
}

function scheduleWindowsDeferredDelete(destination: string): void {
  const oldPath = path.join(
    path.dirname(destination),
    `.yanhuo-uninstall-${process.pid}-${crypto.randomBytes(4).toString("hex")}.old`,
  );
  fs.renameSync(destination, oldPath);
  const worker = "for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 250; Remove-Item -LiteralPath $env:YANHUO_UNINSTALL_OLD -Force -ErrorAction SilentlyContinue; if (-not (Test-Path -LiteralPath $env:YANHUO_UNINSTALL_OLD)) { break } }";
  const encoded = Buffer.from(worker, "utf16le").toString("base64");
  const launcher = `Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','${encoded}')`;
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", launcher], {
    windowsHide: true,
    stdio: "ignore",
    timeout: 10000,
    env: { ...process.env, YANHUO_UNINSTALL_OLD: oldPath },
  });
}

function removeInstalledBinary(destination: string): boolean {
  if (!fs.existsSync(destination)) return false;
  if (process.platform === "win32" && pathsEqual(process.execPath, destination)) {
    scheduleWindowsDeferredDelete(destination);
    return true;
  }
  try {
    fs.rmSync(destination, { force: true });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (process.platform === "win32" && (code === "EFAULT" || code === "EBUSY" || code === "EPERM" || code === "EACCES")) {
      scheduleWindowsDeferredDelete(destination);
      return true;
    }
    throw error;
  }
}

export function uninstallBinary(options: InstallActionOptions = {}): InstallActionResult {
  const binDir = path.resolve(options.binDir?.trim() || defaultInstallBinDir());
  const destination = path.join(binDir, binaryNameForPlatform());
  const exists = fs.existsSync(destination);
  const dryRun = Boolean(options.dryRun);
  const pathSkipped = Boolean(options.noPath);

  if (dryRun) {
    return {
      action: "uninstall",
      ok: true,
      dryRun: true,
      destination,
      binDir,
      removed: exists,
      pathUpdated: false,
      pathSkipped,
      pathDetail: pathSkipped
        ? "PATH cleanup skipped (--no-path)"
        : process.platform === "win32"
          ? `would remove ${binDir} from Windows User PATH if present`
          : `would remove yanhuo-coder block from ${detectUnixShellProfile()} if present`,
      ...(process.platform === "win32" ? {} : { profile: detectUnixShellProfile() }),
    };
  }

  // Clean PATH BEFORE deleting the binary so a locked executable never leaves
  // dangling PATH entries behind.
  let pathUpdated = false;
  let pathDetail = "PATH cleanup skipped (--no-path)";
  let profile: string | undefined;
  if (!pathSkipped) {
    if (process.platform === "win32") {
      const res = updateWindowsUserPath(binDir, "remove");
      pathUpdated = res.changed;
      pathDetail = res.detail;
    } else {
      const res = updateUnixShellPath(binDir, "remove");
      pathUpdated = res.changed;
      pathDetail = res.detail;
      profile = res.profile;
    }
  }

  const removed = removeInstalledBinary(destination);

  return {
    action: "uninstall",
    ok: true,
    dryRun: false,
    destination,
    binDir,
    removed,
    pathUpdated,
    pathSkipped,
    pathDetail,
    ...(profile ? { profile } : {}),
  };
}
