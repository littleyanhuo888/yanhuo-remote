import { capabilitiesFor } from "./capabilities";
import { streamAnthropicStep } from "./anthropic";
import {
	asProviderError,
	isAbortLikeError,
	isNetworkLikeError,
	isProviderRequestError,
	isReasoningUnsupportedError,
	ProviderRequestError,
} from "./errors";
import { ProviderHttpClient } from "./http";
import { streamOpenAiChatStep } from "./openai-chat";
import { streamOpenAiResponsesStep } from "./openai-responses";
import type {
	ProviderTransportOptions,
	StreamerResult,
	StreamModelStepOptions,
} from "./types";

export interface ProviderStreamer {
	streamModelStep(options: StreamModelStepOptions): Promise<StreamerResult>;
}

async function streamWithClient(
	options: StreamModelStepOptions,
	http: ProviderHttpClient,
): Promise<StreamerResult> {
	if (!options.provider.id) {
		throw new ProviderRequestError("Provider id is required", {
			kind: "bad_request",
			providerId: "unknown",
			retryable: false,
		});
	}
	if (options.provider.enabled === false) {
		throw new ProviderRequestError(`Provider ${options.provider.id} is disabled`, {
			kind: "bad_request",
			providerId: options.provider.id,
			retryable: false,
		});
	}
	if (!options.model.trim()) {
		throw new ProviderRequestError(`Provider ${options.provider.id} requires a model`, {
			kind: "bad_request",
			providerId: options.provider.id,
			retryable: false,
		});
	}

	const invoke = async (effort: typeof options.reasoningEffort): Promise<StreamerResult> => {
		const capabilities = capabilitiesFor(
			options.provider,
			options.model,
			effort,
			options.maxOutputTokens,
		);
		const protocolOptions = { ...options, http, capabilities };
		if (options.provider.protocol === "anthropic") {
			return streamAnthropicStep(protocolOptions);
		}
		if (options.provider.protocol === "openai-responses") {
			try {
				return await streamOpenAiResponsesStep(protocolOptions);
			} catch (error) {
				if (
					isProviderRequestError(error) &&
					(error.status === 404 || error.status === 405)
				) {
					return streamOpenAiChatStep(protocolOptions);
				}
				throw error;
			}
		}
		return streamOpenAiChatStep(protocolOptions);
	};

	const initialCapabilities = capabilitiesFor(
		options.provider,
		options.model,
		options.reasoningEffort,
		options.maxOutputTokens,
	);
	try {
		return await invoke(options.reasoningEffort);
	} catch (error) {
		if (options.signal?.aborted || isAbortLikeError(error)) {
			throw asProviderError(error, options.provider, "cancelled");
		}
		if (!isProviderRequestError(error) && isNetworkLikeError(error)) {
			throw asProviderError(error, options.provider, "network");
		}
		if (
			initialCapabilities.sendReasoning &&
			initialCapabilities.effectiveEffort !== "off" &&
			isReasoningUnsupportedError(error) &&
			!options.signal?.aborted
		) {
			const downgraded = await invoke("off");
			return { ...downgraded, reasoningDowngraded: true };
		}
		throw error;
	}
}

export function createProviderStreamer(
	transportOptions: ProviderTransportOptions = {},
): ProviderStreamer {
	const http = new ProviderHttpClient(transportOptions);
	return {
		streamModelStep: (options) => streamWithClient(options, http),
	};
}

export async function streamModelStep(
	options: StreamModelStepOptions,
): Promise<StreamerResult> {
	return createProviderStreamer().streamModelStep(options);
}
