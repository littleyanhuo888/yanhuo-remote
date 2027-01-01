import { StringDecoder } from "node:string_decoder";
import { ConfigManager } from "../../../packages/config/src/index";
import type {
	ProviderProtocol,
	ReasoningEffort,
} from "../../../packages/shared/src/index";
import { CliUsageError } from "./args";
import { ConsolePrompter } from "./io";

const ALLOWED_PROTOCOLS = [
	"openai",
	"openai-chat",
	"openai-compatible",
	"openai-responses",
	"anthropic",
	"ollama",
];

const ALLOWED_REASONING_EFFORTS = [
	"off",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export function maskedKey(prompt: ConsolePrompter): Promise<string> {
	return prompt.withRawInput(
		(input, output, signal) =>
			new Promise<string>((resolve, reject) => {
				let value = "";
				const decoder = new StringDecoder("utf8");
				const finish = (cancel: boolean) => {
					const trailing = decoder.end();
					if (!cancel && trailing) {
						for (const ch of trailing) {
							if (ch >= " ") {
								value += ch;
								output.write("*");
							}
						}
					}
					input.off("data", read);
					input.off("end", abort);
					signal.removeEventListener("abort", abort);
					output.write("\n");
					if (cancel) {
						reject(new CliUsageError("Setup cancelled"));
					} else {
						resolve(value.trim());
					}
				};
				const abort = () => finish(true);
				const read = (data: Buffer | string) => {
					const text = Buffer.isBuffer(data) ? decoder.write(data) : data;
					for (const ch of text) {
						if (ch === "\r" || ch === "\n") {
							return finish(false);
						}
						if (ch === "\x03" || ch === "\x04" || ch === "\x1b") {
							return abort();
						}
						if (ch === "\b" || ch === "\x7f") {
							if (value) {
								const chars = Array.from(value);
								chars.pop();
								value = chars.join("");
								output.write("\b \b");
							}
						} else if (ch >= " ") {
							value += ch;
							output.write("*");
						}
					}
				};
				output.write("API key (hidden, Enter to skip)> ");
				signal.addEventListener("abort", abort, { once: true });
				input.once("end", abort);
				input.on("data", read);
			}),
	);
}

export async function configureProvider(
	manager: ConfigManager,
	args: string[],
	activate: boolean,
): Promise<void> {
	if (args.length > 4) {
		throw new CliUsageError(
			"Expected [id] [baseUrl] [model] [protocol]. Never put API keys in arguments.",
		);
	}
	const prompt = new ConsolePrompter();
	const ask = async (
		index: number,
		title: string,
		fallback = "",
	): Promise<string> => {
		if (args[index]) {
			return args[index].trim();
		}
		if (!prompt.isTTY) {
			if (fallback) {
				return fallback;
			}
			throw new CliUsageError(
				"Provide id, base URL and model or run yanhuo init in a terminal",
			);
		}
		const suffix = fallback ? ` [${fallback}]` : "";
		const answer = await prompt.questionDetailed(`${title}${suffix}> `);
		if (answer.closed || answer.cancelled) {
			throw new CliUsageError("Setup cancelled");
		}
		return answer.answer.trim() || fallback;
	};

	try {
		const id = await ask(0, "Provider ID");
		if (
			!/^[a-zA-Z0-9._-]+$/.test(id) ||
			manager.loadConfig().providers.some((provider) => provider.id === id)
		) {
			throw new CliUsageError("Choose a unique provider ID");
		}

		const rawUrl = await ask(1, "Base URL");
		let url: URL;
		try {
			url = new URL(rawUrl);
		} catch {
			throw new CliUsageError("Invalid base URL");
		}
		const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(
			url.hostname,
		);
		if (
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			!(url.protocol === "https:" || (url.protocol === "http:" && isLoopback))
		) {
			throw new CliUsageError(
				"Use HTTPS or a local endpoint without credentials",
			);
		}

		const model = await ask(2, "Default model");
		if (!model) {
			throw new CliUsageError("A model is required");
		}

		const protocol = await ask(
			3,
			"Protocol (openai-compatible, openai-responses, anthropic, ollama)",
			"openai-compatible",
		);
		if (!ALLOWED_PROTOCOLS.includes(protocol)) {
			throw new CliUsageError("Invalid protocol");
		}

		const apiKey =
			process.env.YANHUO_INIT_API_KEY ??
			(prompt.canUseRawMode ? await maskedKey(prompt) : "");
		if (!apiKey && !prompt.canUseRawMode && protocol !== "ollama") {
			throw new CliUsageError(
				"Set YANHUO_INIT_API_KEY or use a terminal with masked input",
			);
		}

		const { state } = manager.upsertProvider({
			id,
			name: id,
			protocol: protocol as ProviderProtocol,
			baseUrl: url.href,
			apiKey,
			defaultModel: model,
		});
		if (activate && state.active.providerId !== id) {
			manager.setActiveSelection({ providerId: id, model });
		}
	} finally {
		prompt.close();
	}
}

export function configSelection(manager: ConfigManager, args: string[]) {
	const [op, rawKey, value] = args;
	const key = rawKey?.replace(/^active\./, "");
	const expectedArgs = op === "get" ? 2 : 3;
	if (
		!key ||
		!["providerId", "model", "reasoningEffort"].includes(key) ||
		args.length !== expectedArgs
	) {
		throw new CliUsageError("Use providerId, model or reasoningEffort");
	}
	if (op === "set") {
		if (!value?.trim()) {
			throw new CliUsageError("A value is required");
		}
		if (key === "reasoningEffort") {
			if (!ALLOWED_REASONING_EFFORTS.includes(value)) {
				throw new CliUsageError("Invalid reasoning effort");
			}
			manager.setActiveSelection({
				reasoningEffort: value as ReasoningEffort,
			});
		} else {
			manager.setActiveSelection(
				key === "model" ? { model: value } : { providerId: value },
			);
		}
	}
	const { active } = manager.loadConfig();
	if (key === "model") return active.model;
	if (key === "providerId") return active.providerId;
	return active.reasoningEffort;
}
