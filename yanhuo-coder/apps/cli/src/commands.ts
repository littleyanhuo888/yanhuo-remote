import { configSelection, configureProvider } from "./setup";
import fs from "node:fs";
import path from "node:path";
import { ConfigManager, type McpServerConfig, type PublicProvidersState, type YanhuoCoderConfig } from "../../../packages/config/src/index";
import type { ModelDiscoveryResult } from "../../../packages/providers/src/index";
import type { AgentRuntime } from "../../../packages/runtime/src/index";
import { SkillRegistry } from "../../../packages/skills/src/index";
import {
  errorMessage,
  redactSecrets,
  type PermissionMode,
  type ProviderConfig,
  type ReasoningEffort,
} from "../../../packages/shared/src/index";
import { CLI_VERSION, CliUsageError, parseCommandArgs, type ParsedInvocation } from "./args";
import {
  detectPathRegistration,
  detectWindowsUserPathRegistration,
  installBinary,
  uninstallBinary,
  type InstallActionOptions,
} from "./install";
import { ConsolePrompter } from "./io";
import { createCliRuntime, requireWorkspace, resolveWorkspace } from "./runtime";

function print(text = ""): void {
  process.stdout.write(`${text}\n`);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

interface InfoRuntime {
  runtime: AgentRuntime;
  close: () => Promise<void>;
}

function openInfoRuntime(options: ParsedInvocation["options"]): InfoRuntime {
  const prompter = new ConsolePrompter();
  const runtime = createCliRuntime(prompter, options);
  return {
    runtime,
    close: async () => {
      await runtime.closeAsync();
      prompter.close();
    },
  };
}

function expectSubcommand(positionals: string[], allowed: readonly string[], command: string): void {
  if (positionals.length === 0) return;
  if (positionals.length === 1 && allowed.includes(positionals[0]!)) return;
  throw new CliUsageError(`invalid ${command} subcommand or argument: ${positionals.join(" ")}`);
}

const SENSITIVE_URL_PARAMETER = /^(api[-_]?key|key|token|access[-_]?token|secret|password|authorization|auth|signature|sig|credential)$/i;

function sensitiveUrlParameter(name: string, value: string): boolean {
  return SENSITIVE_URL_PARAMETER.test(name) || /^sk-[A-Za-z0-9_-]{8,}/.test(value);
}

function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const name of [...url.searchParams.keys()]) {
      const values = url.searchParams.getAll(name);
      if (values.some((item) => sensitiveUrlParameter(name, item))) url.searchParams.set(name, "[redacted]");
    }
    return url.toString();
  } catch {
    const withoutCredentials = value.replace(/\/\/[^\s/@]+@/, "//");
    const withoutSensitiveParameters = withoutCredentials.replace(
      /([?&](?:api[-_]?key|key|token|access[-_]?token|secret|password|authorization|auth|signature|sig|credential)=)[^&\s]+/gi,
      "$1[redacted]",
    );
    return String(redactSecrets(withoutSensitiveParameters));
  }
}

function sanitizeProvidersState(state: PublicProvidersState): PublicProvidersState {
  return {
    ...state,
    providers: state.providers.map((provider) => ({ ...provider, baseUrl: safeUrl(provider.baseUrl) })),
  };
}

function providerHost(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isLocalProvider(provider: ProviderConfig): boolean {
  if (provider.isLocal) return true;
  const host = providerHost(provider.baseUrl)?.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
}

export async function sessionsCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args);
  expectSubcommand(args.positionals, ["list"], "sessions");
  const cwd = requireWorkspace(parsed.options.cwd);
  const info = openInfoRuntime(parsed.options);
  try {
    const sessions = info.runtime.core.listSessions(cwd).map((session) => ({
      sessionId: session.sessionId,
      cwd: session.cwd,
      title: session.title,
      status: session.status,
      model: session.model ?? null,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.messageCount,
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    }));
    if (parsed.options.json) {
      printJson({ type: "sessions", cwd, count: sessions.length, sessions });
      return 0;
    }
    print(`Sessions in ${cwd}:`);
    if (!sessions.length) {
      print("  (none)");
      return 0;
    }
    for (const session of sessions) {
      print(`  ${session.sessionId}  ${session.status.padEnd(11)}  ${session.updatedAt}  ${session.model ?? "no model"}`);
      print(`    ${session.title || "(untitled)"} · ${session.messageCount} messages`);
    }
    return 0;
  } finally {
    await info.close();
  }
}

function configuredModelRows(runtime: AgentRuntime) {
  return runtime.modelOptions().map((option) => ({
    qualified: option.qualified,
    providerId: option.providerId,
    providerName: option.providerName,
    model: option.model,
    label: option.label,
    contextWindow: option.contextWindow,
    maxOutputTokens: option.maxOutputTokens,
    efforts: option.efforts,
  }));
}

function printConfiguredModels(rows: ReturnType<typeof configuredModelRows>, activeQualified: string): void {
  if (!rows.length) {
    print("No configured models. Add a provider/model to the Yanhuo Coder configuration.");
    return;
  }
  for (const row of rows) {
    const active = row.qualified === activeQualified ? "*" : " ";
    const context = row.contextWindow ? `, context ${row.contextWindow}` : "";
    const maxOutput = row.maxOutputTokens ? `, max output ${row.maxOutputTokens}` : "";
    print(`${active} ${row.qualified}`);
    print(`    ${row.label} · provider ${row.providerName}${context}${maxOutput}`);
  }
}

async function discoverModelRows(runtime: AgentRuntime, providerId?: string): Promise<{ results: ModelDiscoveryResult[]; error: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("model discovery timed out")), 8000);
  if (timer.unref) timer.unref();
  try {
    const results = providerId
      ? [await runtime.providerRegistry().listModels(providerId, controller.signal)]
      : await runtime.providerRegistry().listModels(undefined, controller.signal);
    return { results, error: null };
  } catch (error) {
    return { results: [], error: errorMessage(error) };
  } finally {
    clearTimeout(timer);
  }
}

function printDiscoveredModels(results: ModelDiscoveryResult[]): void {
  if (!results.length) {
    print("No providers were available for discovery.");
    return;
  }
  for (const result of results) {
    print(`${result.providerId}:`);
    if (result.error) {
      print(`  error: ${result.error}${result.status ? ` (HTTP ${result.status})` : ""}`);
      continue;
    }
    if (!result.models.length) {
      print("  (no models returned)");
      continue;
    }
    for (const model of result.models) {
      const context = model.contextWindow ? `, context ${model.contextWindow}` : "";
      print(`  ${model.id}${model.label && model.label !== model.id ? ` — ${model.label}` : ""}${context}`);
    }
  }
}

export async function modelsCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args, ["--discover"]);
  expectSubcommand(args.positionals, ["list"], "models");
  const discover = args.flags.get("--discover") === true;
  const info = openInfoRuntime(parsed.options);
  try {
    const active = info.runtime.providerState().active;
    const activeQualified = active.providerId && active.model ? `${active.providerId}::${active.model}` : "";
    if (!discover) {
      const rows = configuredModelRows(info.runtime);
      if (parsed.options.json) printJson({ type: "models", discover: false, active, models: rows });
      else {
        print(`Active model: ${activeQualified || "(none selected)"}`);
        printConfiguredModels(rows, activeQualified);
      }
      return 0;
    }

    const discovery = await discoverModelRows(info.runtime, parsed.options.provider);
    const failed = discovery.results.filter((result) => Boolean(result.error)).length;
    const succeeded = discovery.results.length - failed;
    const modelCount = discovery.results.reduce((total, result) => total + result.models.length, 0);
    const ok = !discovery.error && discovery.results.length > 0 && succeeded > 0;
    const partial = ok && failed > 0;
    const discoveryError = discovery.error ?? (discovery.results.length === 0
      ? "no providers were available for model discovery"
      : succeeded === 0
        ? `model discovery failed for all ${failed} provider(s)`
        : failed > 0
          ? `partial model discovery: ${failed} of ${discovery.results.length} provider(s) failed`
          : null);
    const summary = {
      providers: discovery.results.length,
      succeeded,
      failed,
      models: modelCount,
      exitPolicy: "zero when at least one provider succeeds; non-zero when discovery is unavailable or every provider fails",
    };
    if (parsed.options.json) {
      printJson({
        type: "models",
        discover: true,
        ok,
        partial,
        active,
        summary,
        ...(discoveryError ? { error: discoveryError } : {}),
        providers: discovery.results,
      });
    } else {
      printDiscoveredModels(discovery.results);
      if (discoveryError) print(`${partial ? "Warning" : "Model discovery failed"}: ${discoveryError}`);
      print(`Discovery summary: ${succeeded} succeeded, ${failed} failed, ${modelCount} model(s).`);
    }
    return ok ? 0 : 1;
  } finally {
    await info.close();
  }
}

export async function providersCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args);
  expectSubcommand(args.positionals, ["list"], "providers");
  const info = openInfoRuntime(parsed.options);
  try {
    const state = sanitizeProvidersState(info.runtime.configManager.publicProvidersState(info.runtime.providerState()));
    if (parsed.options.json) {
      printJson({ type: "providers", ...state });
      return 0;
    }
    print(`Active provider: ${state.active.providerId || "(none)"}; active model: ${state.active.model || "(none)"}; effort: ${state.active.reasoningEffort}`);
    if (!state.providers.length) {
      print("No providers configured.");
      return 0;
    }
    for (const provider of state.providers) {
      const active = provider.id === state.active.providerId ? "*" : " ";
      const enabled = provider.enabled === false ? "disabled" : "enabled";
      print(`${active} ${provider.id} — ${provider.name} (${provider.protocol}, ${enabled})`);
      print(`    ${safeUrl(provider.baseUrl)} · models ${provider.models.length} · key ${provider.hasKey ? "configured" : "not configured"}`);
      if (provider.defaultModel) print(`    default model: ${provider.defaultModel}`);
      if (provider.headers) print(`    headers: ${Object.keys(provider.headers).length} configured (values redacted)`);
    }
    return 0;
  } finally {
    await info.close();
  }
}

function sanitizeMcpServer(server: McpServerConfig): Record<string, unknown> {
  const result: Record<string, unknown> = {
    type: server.type ?? (server.command ? "stdio" : server.url ? "http" : "unknown"),
    enabled: server.enabled !== false,
  };
  if (server.command) result.command = server.command;
  if (server.url) result.url = safeUrl(server.url);
  if (server.cwd) result.cwd = server.cwd;
  if (server.args) result.argsCount = server.args.length;
  if (server.env) result.envKeys = Object.keys(server.env).sort();
  if (server.headers) result.headerKeys = Object.keys(server.headers).sort();
  if (server.timeoutMs) result.timeoutMs = server.timeoutMs;
  return result;
}

function configSummary(config: YanhuoCoderConfig, runtime: AgentRuntime): Record<string, unknown> {
  const providers = sanitizeProvidersState(runtime.configManager.publicProvidersState(runtime.providerState()));
  return {
    version: config.version,
    active: providers.active,
    providers: providers.providers,
    permissionDefaults: redactSecrets(config.permissionDefaults),
    hooks: {
      count: config.hooks.length,
      enabled: config.hooks.filter((hook) => hook.enabled !== false).length,
      events: [...new Set(config.hooks.map((hook) => hook.event))].sort(),
    },
    mcpServers: Object.fromEntries(Object.entries(config.mcpServers).map(([name, server]) => [name, sanitizeMcpServer(server)])),
    memory: redactSecrets(config.memory),
    trustedProjects: config.trustedProjects,
    ui: config.ui,
  };
}

export async function providerCommand(
	parsed: ParsedInvocation,
): Promise<number> {
	const args = parseCommandArgs(parsed.args).positionals;
	const operation = parsed.command === "init" ? "add" : (args.shift() ?? "list");
	if (operation === "list") {
		return providersCommand({ ...parsed, args });
	}
	const manager = new ConfigManager(
		parsed.options.home ? { homeDir: path.resolve(parsed.options.home) } : {},
	);
	const prevState = manager.loadProvidersState();
	const legacySourceBefore = manager.legacyProviderSource;
	if (operation === "add") {
		await configureProvider(manager, args, parsed.command === "init");
	} else {
		const id = args[0];
		if (
			!id ||
			args.length !== 1 ||
			!manager.loadConfig().providers.some((provider) => provider.id === id)
		) {
			throw new CliUsageError("Choose an existing provider ID");
		}
		if (operation === "use") {
			manager.setActiveSelection({ providerId: id });
		} else if (operation === "remove") {
			manager.removeProvider(id);
		} else {
			throw new CliUsageError("Use provider add, list, remove or use");
		}
	}
	if (parsed.options.json) {
		printJson({
			ok: true,
			homeDir: manager.homeDir,
			configFile: manager.paths.configFile,
			...(legacySourceBefore ? { legacyProviderSource: legacySourceBefore } : {}),
		});
	} else {
		print(`Configuration saved to ${manager.paths.configFile} (home: ${manager.homeDir}).`);
		if (legacySourceBefore && prevState.providers.length > 0 && operation === "add") {
			print(`Note: legacy providers were previously loaded from ${legacySourceBefore}.`);
		}
	}
	return 0;
}

export async function configCommand(parsed: ParsedInvocation): Promise<number> {
	const args = parseCommandArgs(parsed.args);
	if (args.positionals[0] === "get" || args.positionals[0] === "set") {
		const manager = new ConfigManager(
			parsed.options.home ? { homeDir: path.resolve(parsed.options.home) } : {},
		);
		const value = configSelection(manager, args.positionals);
		if (parsed.options.json) {
			printJson({ value });
		} else {
			print(value);
		}
		return 0;
	}
  expectSubcommand(args.positionals, ["path", "show"], "config");
  const subcommand = args.positionals[0] ?? "show";
  const configManager = new ConfigManager({ ...(parsed.options.home ? { homeDir: path.resolve(parsed.options.home) } : {}) });
  if (subcommand === "path") {
    if (parsed.options.json) printJson({ type: "config-path", path: configManager.paths.configFile });
    else print(configManager.paths.configFile);
    return 0;
  }
  let info: InfoRuntime;
  try {
    info = openInfoRuntime(parsed.options);
  } catch (error) {
    throw new Error(`configuration could not be loaded from ${configManager.paths.configFile}: ${errorMessage(error)}`);
  }
  try {
    let summary: Record<string, unknown>;
    try {
      summary = configSummary(info.runtime.config, info.runtime);
    } catch (error) {
      throw new Error(`configuration could not be loaded from ${configManager.paths.configFile}: ${errorMessage(error)}`);
    }
    if (parsed.options.json) {
      printJson({ type: "config", path: info.runtime.configManager.paths.configFile, config: summary });
    } else {
      print(`Configuration file: ${info.runtime.configManager.paths.configFile}`);
      print("Redacted configuration summary:");
      print(JSON.stringify(summary, null, 2));
    }
    return 0;
  } finally {
    await info.close();
  }
}

interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  message: string;
  details?: Record<string, unknown>;
}

function checkProbeDirectory(dir: string): string | null {
  const probe = path.join(dir, `.yanhuo-doctor-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, "probe", "utf8");
    if (fs.readFileSync(probe, "utf8") !== "probe") return "read-back mismatch";
    fs.rmSync(probe, { force: true });
    return null;
  } catch (error) {
    return errorMessage(error);
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

async function doctorLocalProviders(runtime: AgentRuntime): Promise<DoctorCheck> {
  const providers = runtime.providerState().providers.filter((provider) => provider.enabled !== false && isLocalProvider(provider));
  if (!providers.length) {
    return { name: "local-provider-discovery", status: "ok", message: "no enabled local providers configured; probe skipped" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("local provider probe timed out")), 1500);
  if (timer.unref) timer.unref();
  try {
    const selected = providers.slice(0, 3);
    const results = await Promise.all(selected.map(async (provider) => {
      try {
        return await runtime.providerRegistry().discoverModels(provider.id, controller.signal);
      } catch (error) {
        return { providerId: provider.id, models: [], error: errorMessage(error) } satisfies ModelDiscoveryResult;
      }
    }));
    const failures = results.filter((result) => result.error).length;
    return {
      name: "local-provider-discovery",
      status: failures === results.length ? "warn" : "ok",
      message: failures === results.length
        ? `all ${results.length} probed local provider endpoint(s) were unreachable`
        : `probed ${results.length} local provider endpoint(s)`,
      details: {
        results: results.map((result) => ({
          providerId: result.providerId,
          modelCount: result.models.length,
          ...(result.error ? { error: result.error } : {}),
          ...(result.status ? { status: result.status } : {}),
        })),
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function doctorCommand(parsed: ParsedInvocation): Promise<number> {
  expectSubcommand(parseCommandArgs(parsed.args).positionals, [], "doctor");
  const cwd = resolveWorkspace(parsed.options.cwd);
  const checks: DoctorCheck[] = [];
  const configManager = new ConfigManager({ ...(parsed.options.home ? { homeDir: path.resolve(parsed.options.home) } : {}) });
  const paths = configManager.paths;
  const homeExistedBefore = fs.existsSync(paths.homeDir);
  const configFileExistedBefore = fs.existsSync(paths.configFile);
  let cwdIsDirectory = false;
  try {
    cwdIsDirectory = fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
  } catch {
    cwdIsDirectory = false;
  }
  checks.push({
    name: "cwd",
    status: cwdIsDirectory ? "ok" : "fail",
    message: cwdIsDirectory ? `workspace exists: ${cwd}` : `workspace does not exist or is not a directory: ${cwd}`,
    details: { cwd },
  });

  const directoryChecks = [
    ["home", paths.homeDir],
    ["sessions", paths.sessionsDir],
    ["logs", paths.logsDir],
    ["cache", paths.cacheDir],
    ["memory", paths.memoryDir],
  ] as const;
  const badDirectories: Record<string, string> = {};
  for (const [name, dir] of directoryChecks) {
    const error = checkProbeDirectory(dir);
    if (error) badDirectories[name] = error;
  }
  checks.push({
    name: "config-directories",
    status: Object.keys(badDirectories).length ? "fail" : "ok",
    message: Object.keys(badDirectories).length
      ? "one or more configuration directories are not writable"
      : homeExistedBefore
        ? `configuration directories are writable under ${paths.homeDir} (existing)`
        : `configuration directories initialized and writable under ${paths.homeDir} (first run)`,
    details: {
      homeDir: paths.homeDir,
      configFile: paths.configFile,
      existed: homeExistedBefore,
      initialized: !homeExistedBefore,
      configFileExisted: configFileExistedBefore,
      errors: badDirectories,
    },
  });

  const pathReg = detectPathRegistration();
  const userPathReg = !pathReg.registered && process.platform === "win32"
    ? detectWindowsUserPathRegistration()
    : null;
  checks.push({
    name: "path-registration",
    status: pathReg.registered ? "ok" : "warn",
    message: pathReg.registered
      ? `yanhuo found on PATH: ${pathReg.paths.join(", ")}`
      : userPathReg?.registered
        ? `yanhuo is registered in Windows User PATH (${userPathReg.paths.join(", ")}) but not yet active in the current terminal; restart your terminal to pick it up`
        : `yanhuo is not on PATH; run 'yanhuo install' (default: ${pathReg.defaultBinDir}) or scripts/install.${process.platform === "win32" ? "ps1" : "sh"}`,
    details: {
      registered: pathReg.registered,
      paths: pathReg.paths,
      ...(userPathReg ? { registeredInUserPath: userPathReg.registered, userPaths: userPathReg.paths } : {}),
      defaultBinDir: pathReg.defaultBinDir,
    },
  });

  let info: InfoRuntime | null = null;
  let config: YanhuoCoderConfig | null = null;
  try {
    try {
      info = openInfoRuntime(parsed.options);
      config = info.runtime.config;
      const legacySource = info.runtime.configManager.legacyProviderSource;
      checks.push({
        name: "config-file",
        status: "ok",
        message: configFileExistedBefore
          ? `configuration loaded from ${paths.configFile} (${Object.keys(config.mcpServers).length} MCP server(s), ${config.hooks.length} hook(s))`
          : `no config.json at ${paths.configFile} yet (using defaults${legacySource ? `; legacy providers loaded from ${legacySource}` : ""})`,
        details: {
          path: paths.configFile,
          existed: configFileExistedBefore,
          ...(legacySource ? { legacyProviderSource: legacySource } : {}),
        },
      });
    } catch (error) {
      checks.push({
        name: "config-file",
        status: "fail",
        message: `configuration could not be loaded: ${errorMessage(error)}`,
        details: { path: paths.configFile },
      });
    }

    if (info && config) {
      const state = info.runtime.providerState();
      if (!state.providers.length) {
        checks.push({ name: "providers", status: "warn", message: "no providers are configured; agent runs need at least one provider/model" });
      } else {
        try {
          const resolved = info.runtime.providerRegistry().resolveModel();
          checks.push({
            name: "providers",
            status: "ok",
            message: `${state.providers.length} provider(s); active ${resolved.qualified}`,
            details: { providerCount: state.providers.length, active: state.active },
          });
        } catch (error) {
          checks.push({
            name: "providers",
            status: "fail",
            message: `active provider/model is not usable: ${errorMessage(error)}`,
            details: { providerCount: state.providers.length, active: state.active },
          });
        }
      }

      try {
        const count = info.runtime.core.listSessions().length;
        const probeError = checkProbeDirectory(paths.sessionsDir);
        if (probeError) throw new Error(probeError);
        checks.push({ name: "session-store", status: "ok", message: `session store is readable and writable (${count} session(s))`, details: { sessionsDir: paths.sessionsDir, count } });
      } catch (error) {
        checks.push({ name: "session-store", status: "fail", message: `session store check failed: ${errorMessage(error)}`, details: { sessionsDir: paths.sessionsDir } });
      }

      checks.push(await doctorLocalProviders(info.runtime));
    }
  } finally {
    if (info) await info.close();
  }

  const failures = checks.filter((check) => check.status === "fail").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  const result = {
    type: "doctor",
    version: CLI_VERSION,
    ok: failures === 0,
    summary: { checks: checks.length, failures, warnings },
    cwd,
    checks,
  };
  if (parsed.options.json) {
    printJson(result);
  } else {
    print(`Yanhuo Coder doctor ${CLI_VERSION}`);
    for (const check of checks) print(`  [${check.status}] ${check.name}: ${check.message}`);
    print(`Summary: ${failures} failure(s), ${warnings} warning(s).`);
  }
  return failures ? 1 : 0;
}

export async function skillsCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args);
  expectSubcommand(args.positionals, ["list"], "skills");
  const cwd = requireWorkspace(parsed.options.cwd);
  const info = openInfoRuntime(parsed.options);
  try {
    const registry = await SkillRegistry.scan({ cwd, homeDir: info.runtime.configManager.homeDir });
    const skills = registry.list().map((skill) => ({
      name: skill.name,
      description: skill.description,
      path: skill.path,
      root: skill.root,
      source: skill.source,
      rootKind: skill.rootKind,
    }));
    if (parsed.options.json) {
      printJson({ type: "skills", count: skills.length, skills });
      return 0;
    }
    if (!skills.length) {
      print(`No skills found in user or project skill roots for ${cwd}.`);
      return 0;
    }
    for (const skill of skills) {
      print(`${skill.name} (${skill.source}/${skill.rootKind})`);
      print(`  ${skill.description || "No description provided."}`);
      print(`  ${skill.path}`);
    }
    return 0;
  } finally {
    await info.close();
  }
}

export async function mcpCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args);
  expectSubcommand(args.positionals, ["list"], "mcp");
  const info = openInfoRuntime(parsed.options);
  try {
    const servers: Array<Record<string, unknown> & { name: string }> = Object.entries(info.runtime.config.mcpServers).map(([name, server]) => ({
      name,
      ...sanitizeMcpServer(server),
    }));
    if (parsed.options.json) {
      printJson({ type: "mcp", count: servers.length, servers });
      return 0;
    }
    if (!servers.length) {
      print("No MCP servers configured.");
      return 0;
    }
    for (const server of servers) {
      const target = typeof server.command === "string" ? `command ${server.command}` : typeof server.url === "string" ? `url ${server.url}` : "no command/url";
      print(`${server.name}: ${String(server.type)} · ${target} · ${server.enabled === false ? "disabled" : "enabled"}`);
      const envKeys = Array.isArray(server.envKeys) ? server.envKeys.length : 0;
      const headerKeys = Array.isArray(server.headerKeys) ? server.headerKeys.length : 0;
      if (envKeys || headerKeys) print(`  sensitive values omitted (${envKeys} env, ${headerKeys} headers)`);
    }
    return 0;
  } finally {
    await info.close();
  }
}

export async function memoryCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args);
  const action = args.positionals[0] ?? "show";
  const cwd = resolveWorkspace(parsed.options.cwd);
  const info = openInfoRuntime(parsed.options);
  try {
    const storeFile = info.runtime.memoryStore.file;
    const editableFile = info.runtime.configManager.memoryFilePath(cwd);
    const memoryKinds = new Set(["fact", "decision", "preference"]);
    const joinedText = (start: number) => args.positionals.slice(start).join(" ").trim();
    const writeResult = (type: string, changed: boolean, extra: Record<string, unknown> = {}) => {
      if (parsed.options.json) printJson({ type, changed, memoryStoreFile: storeFile, editableMemoryFile: editableFile, ...extra });
      else print(changed ? "Memory updated." : "Memory entry not found.");
      return changed ? 0 : 1;
    };

    if (action === "path" && args.positionals.length === 1) {
      if (parsed.options.json) printJson({ type: "memory-path", memoryStoreFile: storeFile, editableMemoryFile: editableFile });
      else print(editableFile);
      return 0;
    }
    if (action === "add-user") {
      const text = joinedText(1);
      if (!text) throw new CliUsageError("usage: yanhuo memory add-user <preference text>");
      info.runtime.memoryStore.rememberUserPreference(text);
      return writeResult("memory-add-user", true, { value: text });
    }
    if (action === "forget-user") {
      const text = joinedText(1);
      if (!text) throw new CliUsageError("usage: yanhuo memory forget-user <preference text>");
      return writeResult("memory-forget-user", info.runtime.memoryStore.forgetUserPreference(text), { value: text });
    }
    if (action === "add-project" || action === "forget-project") {
      const kind = args.positionals[1] ?? "";
      const text = joinedText(2);
      if (!memoryKinds.has(kind) || !text) {
        throw new CliUsageError(`usage: yanhuo memory ${action} <fact|decision|preference> <text>`);
      }
      const typedKind = kind as "fact" | "decision" | "preference";
      const changed = action === "add-project"
        ? (info.runtime.memoryStore.rememberProject(cwd, typedKind, text), true)
        : info.runtime.memoryStore.forgetProject(cwd, typedKind, text);
      return writeResult(`memory-${action}`, changed, { kind: typedKind, value: text, project: cwd });
    }
    if (action !== "show" || args.positionals.length > 1) {
      throw new CliUsageError("usage: yanhuo memory [show|path|add-user|forget-user|add-project|forget-project]");
    }

    const memory = info.runtime.memoryStore.load();
    const projectMemory = info.runtime.memoryStore.project(cwd);
    let editableMarkdown = "";
    try {
      editableMarkdown = fs.readFileSync(editableFile, "utf8").replace(/^\uFEFF/, "");
    } catch {}
    const summary = {
      memoryStoreFile: storeFile,
      editableMemoryFile: editableFile,
      userPreferences: memory.userPreferences,
      project: {
        facts: projectMemory.facts,
        decisions: projectMemory.decisions,
        preferences: projectMemory.preferences,
        updatedAt: projectMemory.updatedAt,
      },
      editableMarkdown,
      editInstructions: "Edit the Markdown memory file with a text editor; use the add/forget subcommands for structured memory entries.",
    };
    if (parsed.options.json) {
      printJson({ type: "memory", ...summary });
    } else {
      print(`Editable memory file: ${editableFile}`);
      print(`Agent memory store: ${storeFile}`);
      print(`User preferences: ${memory.userPreferences.length}; project facts: ${projectMemory.facts.length}; decisions: ${projectMemory.decisions.length}; project preferences: ${projectMemory.preferences.length}`);
      if (editableMarkdown.trim()) {
        print("\nEditable Markdown memory:");
        print(editableMarkdown.length > 8000 ? `${editableMarkdown.slice(0, 8000)}\n… [truncated]` : editableMarkdown);
      }
      print("Edit the Markdown memory file with a text editor, or use memory add-user/add-project/forget-user/forget-project.");
    }
    return 0;
  } finally {
    await info.close();
  }
}

type AcpMainModule = {
  runAcpStdio?: (options: {
    homeDir?: string;
    cwd?: string;
    agentVersion?: string;
    model?: string;
    providerId?: string;
    effort?: ReasoningEffort;
    permissionMode?: PermissionMode;
    maxSteps?: number;
    maxTotalTokens?: number;
  }) => unknown;
  runAcpStdioDaemon?: (options: {
    homeDir?: string;
    cwd?: string;
    agentVersion?: string;
    model?: string;
    providerId?: string;
    effort?: ReasoningEffort;
    permissionMode?: PermissionMode;
    maxSteps?: number;
    maxTotalTokens?: number;
  }) => Promise<unknown>;
};

function parseInstallArgs(argv: string[]): InstallActionOptions {
  const options: InstallActionOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--no-path") {
      options.noPath = true;
    } else if (token === "--dry-run") {
      options.dryRun = true;
    } else if (token === "--bin-dir") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new CliUsageError("missing value for --bin-dir");
      options.binDir = value;
    } else if (token.startsWith("--bin-dir=")) {
      const value = token.slice("--bin-dir=".length);
      if (!value) throw new CliUsageError("missing value for --bin-dir");
      options.binDir = value;
    } else {
      throw new CliUsageError(`unknown option for install/uninstall: ${token}`);
    }
  }
  return options;
}

export async function installCommand(parsed: ParsedInvocation): Promise<number> {
  const options = parseInstallArgs(parsed.args);
  const result = installBinary(options);
  if (parsed.options.json) {
    printJson({ type: "install", ...result });
    return 0;
  }
  print(result.dryRun ? `[dry-run] Would install ${result.source} -> ${result.destination}` : result.copied ? `Installed ${result.source} -> ${result.destination}` : `Binary already installed at ${result.destination}`);
  print(`PATH: ${result.pathDetail}`);
  if (!result.dryRun && !result.pathSkipped && result.pathUpdated) {
    print("Restart your terminal (or reload your shell profile) to use 'yanhuo' on PATH.");
  }
  return 0;
}

export async function uninstallCommand(parsed: ParsedInvocation): Promise<number> {
  const options = parseInstallArgs(parsed.args);
  const result = uninstallBinary(options);
  if (parsed.options.json) {
    printJson({ type: "uninstall", ...result });
    return 0;
  }
  print(result.dryRun ? `[dry-run] Would remove ${result.destination}${result.removed ? "" : " (not currently present)"}` : result.removed ? `Removed ${result.destination}` : `No installed binary found at ${result.destination}`);
  print(`PATH: ${result.pathDetail}`);
  return 0;
}

export async function acpCommand(parsed: ParsedInvocation): Promise<number> {
  const acpArgs = parseCommandArgs(parsed.args, ["--daemon"]);
  expectSubcommand(acpArgs.positionals, [], "acp");
  const useDaemon = acpArgs.flags.has("--daemon");
  const cwd = requireWorkspace(parsed.options.cwd);
  let module: AcpMainModule;
  try {
    module = await import("../../acp/src/main");
  } catch (error) {
    throw new Error(`ACP server is not available yet: ${errorMessage(error)}`);
  }
  const options = {
    ...(parsed.options.home ? { homeDir: path.resolve(parsed.options.home) } : {}),
    cwd,
    agentVersion: CLI_VERSION,
    ...(parsed.options.model ? { model: parsed.options.model } : {}),
    ...(parsed.options.provider ? { providerId: parsed.options.provider } : {}),
    ...(parsed.options.effort ? { effort: parsed.options.effort } : {}),
    ...(parsed.options.permissionMode ? { permissionMode: parsed.options.permissionMode } : {}),
    ...(parsed.options.maxSteps !== undefined ? { maxSteps: parsed.options.maxSteps } : {}),
    ...(parsed.options.maxTotalTokens !== undefined ? { maxTotalTokens: parsed.options.maxTotalTokens } : {}),
  };
  if (useDaemon) {
    if (typeof module.runAcpStdioDaemon !== "function") throw new Error("daemon-backed ACP entry runAcpStdioDaemon is not available");
    if (parsed.options.verbose) process.stderr.write("[debug] starting daemon-backed ACP stdio server\n");
    await module.runAcpStdioDaemon(options);
    return 0;
  }
  if (typeof module.runAcpStdio !== "function") throw new Error("ACP server entry runAcpStdio is not available");
  if (parsed.options.verbose) process.stderr.write("[debug] starting ACP stdio server\n");
  module.runAcpStdio(options);
  return 0;
}
