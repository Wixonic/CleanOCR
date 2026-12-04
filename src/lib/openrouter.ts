import { OpenRouter } from "@openrouter/sdk";
import type {
	ChatContentItems,
	ChatFormatJsonSchemaConfig,
	ChatFunctionTool,
	ChatMessages,
	ChatResult,
	ChatToolChoice
} from "@openrouter/sdk/models";

import { config } from "../config.ts";
import { logger } from "./logger.ts";
import type { AgentMessage, AgentToolCall, OcrEngine, UsageState } from "./types.ts";

const maximumAttempts = 5;
const baseRetryDelayMilliseconds = 1500;

export interface ChatCompletionResult {
	content: string;
	toolCalls: AgentToolCall[];
	usage: UsageState;
	model: string;
	finishReason: string | null;
};

export interface ChatCompletionRequest {
	model: string;
	messages: ChatMessages[];
	tools?: ChatFunctionTool[];
	toolChoice?: "auto" | "none" | "required";
	responseFormat?: ChatFormatJsonSchemaConfig;
	temperature?: number;
	maxTokens?: number;
	timeoutMilliseconds?: number;
	signal?: AbortSignal;
};

export interface OcrPageRequest {
	model: string;
	engine: OcrEngine;
	pdfBytes: Uint8Array;
	filename: string;
	signal?: AbortSignal;
};

export interface OcrPageImage {
	mediaType: string;
	base64?: string;
	url?: string;
};

export interface OcrPageResponse {
	text: string;
	images: OcrPageImage[];
	usage: UsageState;
	model: string;
	engine: OcrEngine;
	rawResponse: unknown;
};

interface RawOcrContentPart {
	type?: string;
	text?: string;
	image_url?: {
		url?: string;
	};
};

interface RawOcrAnnotation {
	type?: string;
	file?: {
		content?: RawOcrContentPart[];
	};
};

interface RawOcrResponse {
	choices?: Array<{
		message?: {
			content?: string | RawOcrContentPart[] | null;
			annotations?: RawOcrAnnotation[];
		};
	}>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
		cost?: number;
	};
	error?: {
		message?: string;
	};
};

let openRouterClient: OpenRouter | undefined;

export const getOpenRouterClient = (): OpenRouter => {
	if (!config.openRouterApiKey) {
		throw new Error("OpenRouter API key is missing. Set OPENROUTER_API_KEY or edit src/secrets.ts.");
	}

	openRouterClient ??= new OpenRouter({
		apiKey: config.openRouterApiKey,
		httpReferer: config.openRouterAppUrl,
		appTitle: config.openRouterAppTitle,
		timeoutMs: 180000,
		retryConfig: {
			strategy: "backoff",
			backoff: {
				initialInterval: baseRetryDelayMilliseconds,
				maxInterval: 30000,
				exponent: 2,
				maxElapsedTime: 600000
			},
			retryConnectionErrors: true
		}
	});

	return openRouterClient;
};

const emptyUsage = (): UsageState => ({
	promptTokens: 0,
	completionTokens: 0,
	totalTokens: 0,
	costUsd: 0
});

const normalizeUsage = (usage: ChatResult["usage"] | RawOcrResponse["usage"]): UsageState => {
	if (!usage) return emptyUsage();

	const promptTokens = "promptTokens" in usage ? usage.promptTokens : (usage.prompt_tokens ?? 0);
	const completionTokens = "completionTokens" in usage ? usage.completionTokens : (usage.completion_tokens ?? 0);
	const totalTokens = "totalTokens" in usage ? usage.totalTokens : (usage.total_tokens ?? 0);
	const costUsd = "cost" in usage ? (usage.cost ?? 0) : 0;

	return {
		promptTokens,
		completionTokens,
		totalTokens,
		costUsd
	};
};

const extractTextContent = (content: ChatResult["choices"][number]["message"]["content"]): string => {
	if (typeof content === "string") return content;
	if (!content) return "";

	return content
		.map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
		.filter((text) => text.length > 0)
		.join("\n");
};

const delay = async (milliseconds: number, signal?: AbortSignal): Promise<void> => {
	await new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Operation cancelled."));
			return;
		}

		let timeout: ReturnType<typeof setTimeout>;

		const onAbort = (): void => {
			clearTimeout(timeout);
			reject(new Error("Operation cancelled."));
		};

		timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, milliseconds);

		signal?.addEventListener("abort", onAbort, { once: true });
	});
};

const isTransientChatError = (error: unknown): boolean => {
	if (!(error instanceof Error)) return false;
	if (error.name === "ResponseValidationError") return true;

	const message = error.message.toLowerCase();

	return message.includes("fetch failed")
		|| message.includes("network")
		|| message.includes("econnreset")
		|| message.includes("etimedout")
		|| message.includes("socket")
		|| message.includes("terminated");
};

const sendChatCompletion = async (request: ChatCompletionRequest): Promise<ChatCompletionResult> => {
	const client = getOpenRouterClient();
	const toolChoice = request.toolChoice as ChatToolChoice | undefined;
	let lastError: unknown;

	for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
		if (request.signal?.aborted) throw new Error("Operation cancelled.");

		try {
			const completion = await client.chat.send({
				chatRequest: {
					model: request.model,
					messages: request.messages,
					stream: false,
					tools: request.tools,
					toolChoice,
					responseFormat: request.responseFormat,
					temperature: request.temperature,
					maxTokens: request.maxTokens
				}
			}, {
				timeoutMs: request.timeoutMilliseconds ?? 180000,
				retryCodes: ["429", "5XX"],
				signal: request.signal
			});

			const choice = completion.choices[0];

			if (!choice) throw new Error("OpenRouter returned no choices.");

			const toolCalls: AgentToolCall[] = (choice.message.toolCalls ?? []).map((toolCall) => ({
				id: toolCall.id,
				name: toolCall.function.name,
				arguments: toolCall.function.arguments
			}));

			return {
				content: extractTextContent(choice.message.content),
				toolCalls,
				usage: normalizeUsage(completion.usage),
				model: completion.model,
				finishReason: choice.finishReason
			};
		} catch (error) {
			if (request.signal?.aborted) throw new Error("Operation cancelled.");

			lastError = error;

			if (attempt >= maximumAttempts || !isTransientChatError(error)) throw error;

			const delayMilliseconds = baseRetryDelayMilliseconds * (2 ** (attempt - 1));
			const message = error instanceof Error ? error.message : String(error);
			logger.warn(`Chat: retrying in ${Math.round(delayMilliseconds / 1000)} s (${message}).`);
			await delay(delayMilliseconds, request.signal);
		}
	}

	throw lastError instanceof Error ? lastError : new Error("OpenRouter chat request failed.");
};

export const convertAgentMessage = (message: AgentMessage): ChatMessages => {
	if (message.role === "assistant") {
		return {
			role: "assistant",
			content: message.content,
			toolCalls: message.toolCalls?.map((toolCall) => ({
				id: toolCall.id,
				type: "function" as const,
				function: {
					name: toolCall.name,
					arguments: toolCall.arguments
				}
			}))
		};
	}

	if (message.role === "tool") {
		return {
			role: "tool",
			content: message.content,
			toolCallId: message.toolCallId ?? ""
		};
	}

	if (message.role === "system") {
		return {
			role: "system",
			content: message.content
		};
	}

	return {
		role: "user",
		content: message.content
	};
};

export const completeAgentChat = async (request: {
	model: string;
	messages: AgentMessage[];
	tools?: ChatFunctionTool[];
	toolChoice?: "auto" | "none" | "required";
	temperature?: number;
	maxTokens?: number;
	timeoutMilliseconds?: number;
	signal?: AbortSignal;
}): Promise<ChatCompletionResult> => {
	return sendChatCompletion({
		model: request.model,
		messages: request.messages.map(convertAgentMessage),
		tools: request.tools,
		toolChoice: request.toolChoice,
		temperature: request.temperature,
		maxTokens: request.maxTokens,
		timeoutMilliseconds: request.timeoutMilliseconds,
		signal: request.signal
	});
};

export const completeContentChat = async (request: {
	model: string;
	system: string;
	content: ChatContentItems[];
	responseFormat?: ChatFormatJsonSchemaConfig;
	temperature?: number;
	maxTokens?: number;
	timeoutMilliseconds?: number;
	signal?: AbortSignal;
}): Promise<ChatCompletionResult> => {
	return sendChatCompletion({
		model: request.model,
		messages: [
			{
				role: "system",
				content: request.system
			},
			{
				role: "user",
				content: request.content
			}
		],
		responseFormat: request.responseFormat,
		temperature: request.temperature,
		maxTokens: request.maxTokens,
		timeoutMilliseconds: request.timeoutMilliseconds,
		signal: request.signal
	});
};

const readRetryAfter = (response: Response): number => {
	const header = response.headers.get("retry-after");
	if (!header) return 0;

	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

	const date = Date.parse(header);
	if (Number.isFinite(date)) return Math.max(0, date - Date.now());

	return 0;
};

const fetchWithRetry = async (url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> => {
	let lastError: unknown;

	for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
		if (signal?.aborted) throw new Error("Operation cancelled.");

		try {
			const response = await fetch(url, {
				...init,
				signal
			});

			if (response.status !== 429 && response.status < 500) return response;

			lastError = new Error(`OpenRouter responded with ${response.status}.`);
			await response.body?.cancel().catch(() => undefined);

			if (attempt < maximumAttempts) {
				const retryAfter = readRetryAfter(response);
				const delayMilliseconds = retryAfter > 0 ? retryAfter : baseRetryDelayMilliseconds * (2 ** (attempt - 1));
				logger.warn(`OCR: retrying in ${Math.round(delayMilliseconds / 1000)} s (${response.status}).`);
				await delay(delayMilliseconds, signal);
			}
		} catch (error) {
			if (signal?.aborted) throw new Error("Operation cancelled.");

			lastError = error;

			if (attempt < maximumAttempts) {
				const delayMilliseconds = baseRetryDelayMilliseconds * (2 ** (attempt - 1));
				logger.warn(`OCR: retrying in ${Math.round(delayMilliseconds / 1000)} s.`);
				await delay(delayMilliseconds, signal);
			}
		}
	}

	throw lastError instanceof Error ? lastError : new Error("OCR request failed.");
};

const decodeDataUrl = (url: string): OcrPageImage => {
	const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);

	if (!match) {
		return {
			mediaType: "image/png",
			url
		};
	}

	const mediaType = match[1] ?? "image/png";
	const data = match[3] ?? "";

	if (match[2] === ";base64") {
		return {
			mediaType,
			base64: data
		};
	}

	return {
		mediaType,
		base64: Buffer.from(decodeURIComponent(data), "utf8").toString("base64")
	};
};

const nativeOcrPrompt = `Transcribe every piece of text visible in this PDF page as Markdown.
Preserve headings, lists, tables, formulas, and reading order.
Return only the transcribed content, with no introduction, summary, comment, or file marker.
If the page contains no text, return an empty string.`;

const stripFileWrapper = (text: string): string => {
	return text
		.trim()
		.replace(/^<file name="[^"]*">\s*/i, "")
		.replace(/\s*<\/file>\s*$/i, "")
		.trim();
};

const extractAnnotation = (parsed: RawOcrResponse): {
	text: string;
	images: OcrPageImage[];
	hasAnnotation: boolean;
} => {
	const annotation = parsed.choices?.[0]?.message?.annotations?.find((candidate) => candidate.type === "file");
	const content = annotation?.file?.content ?? [];
	const textParts: string[] = [];
	const images: OcrPageImage[] = [];

	for (const part of content) {
		if (part.type === "text" && typeof part.text === "string") {
			textParts.push(part.text);
		}

		if (part.type === "image_url" && typeof part.image_url?.url === "string") {
			images.push(decodeDataUrl(part.image_url.url));
		}
	}

	return {
		text: stripFileWrapper(textParts.join("\n\n")),
		images,
		hasAnnotation: content.length > 0
	};
};

const extractMessageText = (parsed: RawOcrResponse): string => {
	const content = parsed.choices?.[0]?.message?.content;

	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";

	return content
		.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
		.filter((text) => text.length > 0)
		.join("\n")
		.trim();
};

const sendOcrRequest = async (
	request: OcrPageRequest,
	engine: OcrEngine,
	prompt: string,
	maximumTokens: number
): Promise<RawOcrResponse> => {
	const base64Pdf = Buffer.from(request.pdfBytes).toString("base64");

	const response = await fetchWithRetry(`${config.openRouterBaseUrl}/chat/completions`, {
		method: "POST",
		headers: {
			"Authorization": `Bearer ${config.openRouterApiKey}`,
			"Content-Type": "application/json",
			"HTTP-Referer": config.openRouterAppUrl,
			"X-Title": config.openRouterAppTitle
		},
		body: JSON.stringify({
			model: request.model,
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: prompt
						},
						{
							type: "file",
							file: {
								filename: request.filename,
								file_data: `data:application/pdf;base64,${base64Pdf}`
							}
						}
					]
				}
			],
			plugins: [
				{
					id: "file-parser",
					pdf: {
						engine
					}
				}
			],
			max_tokens: maximumTokens,
			temperature: 0
		})
	}, request.signal);

	const rawBody = await response.text();

	if (!response.ok) {
		throw new Error(`OpenRouter OCR ${response.status}: ${rawBody.slice(0, 800)}`);
	}

	let parsed: RawOcrResponse;

	try {
		parsed = JSON.parse(rawBody) as RawOcrResponse;
	} catch {
		throw new Error(`Unreadable OCR response: ${rawBody.slice(0, 800)}`);
	}

	if (parsed.error?.message) {
		throw new Error(`OpenRouter OCR: ${parsed.error.message}`);
	}

	return parsed;
};

const runMistralOcrPage = async (request: OcrPageRequest): Promise<OcrPageResponse> => {
	const parsed = await sendOcrRequest(request, "mistral-ocr", "Reply OK.", 5);
	const annotation = extractAnnotation(parsed);

	if (!annotation.hasAnnotation) {
		throw new Error("OpenRouter OCR returned no file annotation.");
	}

	return {
		text: annotation.text,
		images: annotation.images,
		usage: normalizeUsage(parsed.usage),
		model: request.model,
		engine: "mistral-ocr",
		rawResponse: parsed
	};
};

const runNativeOcrPage = async (request: OcrPageRequest): Promise<OcrPageResponse> => {
	const parsed = await sendOcrRequest(request, "native", nativeOcrPrompt, 16000);
	const messageText = extractMessageText(parsed);
	const annotation = messageText.length > 0
		? { text: "", images: [] as OcrPageImage[] }
		: extractAnnotation(parsed);
	const text = messageText.length > 0 ? messageText : annotation.text;

	if (text.length === 0) {
		throw new Error("Native OCR returned no text.");
	}

	return {
		text,
		images: annotation.images,
		usage: normalizeUsage(parsed.usage),
		model: request.model,
		engine: "native",
		rawResponse: parsed
	};
};

export const buildNativeOcrBatchBody = (
	model: string,
	pdfBytes: Uint8Array,
	filename: string
): Record<string, unknown> => {
	const base64Pdf = Buffer.from(pdfBytes).toString("base64");

	return {
		model,
		messages: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: nativeOcrPrompt
					},
					{
						type: "file",
						file: {
							filename,
							file_data: `data:application/pdf;base64,${base64Pdf}`
						}
					}
				]
			}
		],
		max_tokens: 16000,
		temperature: 0
	};
};

export const parseNativeOcrChatBody = (
	body: unknown
): { text: string; usage: UsageState } => {
	const parsed = body as RawOcrResponse | undefined;

	if (!parsed) {
		return {
			text: "",
			usage: emptyUsage()
		};
	}

	const messageText = extractMessageText(parsed);
	const text = messageText.length > 0 ? messageText : extractAnnotation(parsed).text;

	return {
		text,
		usage: normalizeUsage(parsed.usage)
	};
};

export const runOcrPage = async (request: OcrPageRequest): Promise<OcrPageResponse> => {
	if (!config.openRouterApiKey) {
		throw new Error("OpenRouter API key is missing. Set OPENROUTER_API_KEY or edit src/secrets.ts.");
	}

	if (request.engine === "mistral-ocr") return runMistralOcrPage(request);

	try {
		return await runNativeOcrPage(request);
	} catch (error) {
		if (request.signal?.aborted) throw error;

		const message = error instanceof Error ? error.message : String(error);
		logger.warn(`OCR: native engine failed for ${request.filename}; falling back to Mistral OCR (${message}).`);
		return runMistralOcrPage(request);
	}
};

export const buildFunctionTool = (
	name: string,
	description: string,
	parameters: Record<string, unknown>
): ChatFunctionTool => ({
	type: "function",
	function: {
		name,
		description,
		parameters,
		strict: false
	}
});

export const jsonSchemaFormat = (
	name: string,
	description: string,
	schema: Record<string, unknown>
): ChatFormatJsonSchemaConfig => ({
	type: "json_schema",
	jsonSchema: {
		name,
		description,
		schema,
		strict: true
	}
});
