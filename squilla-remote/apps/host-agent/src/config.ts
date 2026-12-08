import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AgentConfig {
	relayUrl: string;
	token: string;
	name?: string;
}

// Windows: %APPDATA%/squilla-remote;其余平台: ~/.config/squilla-remote
const dir = process.env.APPDATA
	? path.join(process.env.APPDATA, "squilla-remote")
	: path.join(os.homedir(), ".config", "squilla-remote");
const file = path.join(dir, "config.json");

export const configPath = file;

export function loadConfig(): AgentConfig {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as AgentConfig;
	} catch {
		return { relayUrl: "", token: "" };
	}
}

export function saveConfig(config: AgentConfig): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
	console.log(`[host-agent] 配置已保存: ${file}`);
}
