import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { BatchObject } from "@openrouter/sdk/models";

import { config } from "../config.ts";
import { logger } from "./logger.ts";
import { completeContentChat, getOpenRouterClient, jsonSchemaFormat } from "./openrouter.ts";
import { readFullOcr, readOcrPage } from "./ocr.ts";
import { createQuestion, makeQuestionIdentifier } from "./questions.ts";
import {
	appendPackageLog,
	ensureDirectory,
	outputDirectory,
	readPackageState,
	readPrompts,
	readQuestions,
	readSettings,
	sanitizeFilename,
	updatePackageState,
	writePackageState
} from "./storage.ts";
import type {
	BatchRequestDescription,
	DocumentState,
	PackageState,
	PromptDefinition,
	Question
} from "./types.ts";

interface BatchPageChunk {
	partNumber: number;
	partCount: number;
	text: string;
};

interface BatchQuestionPayload {
	question: string;
	context: string;
};

interface BatchPartPayload {
	markdown: string;
	questions: BatchQuestionPayload[];
};

interface BatchChatCompletionBody {
	choices?: Array<{
		message?: {
			content?: string | null;
		};
	}>;
};

const partSchema = {
	type: "object",
	additionalProperties: false,
	required: ["markdown", "questions"],
	properties: {
		markdown: {
			type: "string"
		},
		questions: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["question", "context"],
				properties: {
					question: {
						type: "string"
					},
					context: {
						type: "string"
					}
				}
			}
		}
	}
};

const revisionSchema = {
	type: "object",
	additionalProperties: false,
	required: ["markdown"],
	properties: {
		markdown: {
			type: "string"
		}
	}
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

const chunkDocument = async (
	packageIdentifier: string,
	document: DocumentState
): Promise<BatchPageChunk[]> => {
	const chunks: BatchPageChunk[] = [];
	let currentPages: string[] = [];
	let currentLength = 0;

	const flush = (): void => {
		if (currentPages.length === 0) return;

		chunks.push({
			partNumber: chunks.length + 1,
			partCount: 0,
			text: currentPages.join("\n\n")
		});

		currentPages = [];
		currentLength = 0;
	};

	for (let pageNumber = 1; pageNumber <= document.pageCount; pageNumber++) {
		const page = await readOcrPage(packageIdentifier, document.identifier, pageNumber);
		const pageText = page?.text ?? "";

		if (currentLength > 0 && currentLength + pageText.length > config.maximumPageCharacters) {
			flush();
		}

		currentPages.push(`## Page ${pageNumber}\n\n${pageText}`);
		currentLength += pageText.length;

		if (currentLength > config.maximumPageCharacters) {
			flush();
		}
	}

	flush();

	const partCount = chunks.length;

	for (const chunk of chunks) {
		chunk.partCount = partCount;
	}

	return chunks;
};

const buildBatchSystemPrompt = (prompt: PromptDefinition): string => {
	return `${prompt.content}

Batch mode overrides the tool instructions above:
- You cannot call tools. Ignore every instruction to use write_document, ask_user, read_ocr_page, read_document, or finish.
- You receive OCR text for one part of one source document.
- Return only the requested JSON object.
- "markdown" must contain the complete Markdown for this part. Do not use placeholders. Do not repeat content from other parts.
- "questions" must contain precise questions about ambiguous or incomplete OCR. Use an empty array if there are no doubts.
- Never invent facts. If a detail is uncertain but not essential, omit it rather than guessing.
- Do not mention that this is a batch, a part, or an AI-generated document.`;
};

const buildBatchUserPrompt = (
	state: PackageState,
	document: DocumentState,
	chunk: BatchPageChunk
): string => {
	return `Package: ${state.name}
Source document: ${document.filename}
Part: ${chunk.partNumber} of ${chunk.partCount}
Document identifier: ${document.identifier}

OCR text for this part:

${chunk.text}

Write this part of the Markdown course. Keep continuity with the other parts without repeating them.`;
};

const outputFilename = (document: DocumentState): string => {
	const base = sanitizeFilename(document.filename.replace(/\.pdf$/i, ""));
	return `${base}.md`;
};

const createBatch = async (
	state: PackageState,
	prompt: PromptDefinition,
	settingsModel: string
): Promise<void> => {
	const requests: Array<{
		customId: string;
		body: Record<string, unknown>;
	}> = [];
	const requestMap: Record<string, BatchRequestDescription> = {};

	for (const document of state.documents) {
		const chunks = await chunkDocument(state.identifier, document);

		for (const chunk of chunks) {
			const customId = `${document.identifier}__part-${String(chunk.partNumber).padStart(3, "0")}`;

			requestMap[customId] = {
				documentIdentifier: document.identifier,
				partNumber: chunk.partNumber,
				partCount: chunk.partCount
			};

			requests.push({
				customId,
				body: {
					model: settingsModel,
					messages: [
						{
							role: "system",
							content: buildBatchSystemPrompt(prompt)
						},
						{
							role: "user",
							content: buildBatchUserPrompt(state, document, chunk)
						}
					],
					response_format: {
						type: "json_schema",
						json_schema: {
							name: "course_part",
							description: "One part of a Markdown course.",
							strict: true,
							schema: partSchema
						}
					},
					temperature: 0.2,
					max_tokens: 16000
				}
			});
		}
	}

	if (requests.length === 0) throw new Error("No batch requests were generated.");

	const client = getOpenRouterClient();

	const batch = await client.batch.createBatches({
		batchSubmitBody: {
			endpoint: "/v1/chat/completions",
			model: settingsModel,
			completionWindow: "24h",
			requests
		}
	});

	await updatePackageState(state.identifier, (currentState) => {
		currentState.batchIdentifier = batch.id;
		currentState.batchStatus = batch.status;
		currentState.batchRequestMap = requestMap;
		currentState.batchCostRecorded = false;
		currentState.status = "writing";
		currentState.error = undefined;
		currentState.currentStep = `Batch submitted (${requests.length} requests)`;
	});

	await appendPackageLog(state.identifier, {
		event: "batch_submitted",
		batchIdentifier: batch.id,
		requestCount: requests.length
	});

	logger.info(`Batch ${batch.id} submitted for ${state.name} (${requests.length} requests).`);
};

const waitForBatch = async (packageIdentifier: string, signal?: AbortSignal): Promise<void> => {
	const state = await readPackageState(packageIdentifier);
	const batchIdentifier = state.batchIdentifier;

	if (!batchIdentifier) throw new Error("No batch identifier is stored for this package.");

	const settings = await readSettings();
	const client = getOpenRouterClient();
	const terminalStatuses = new Set(["completed", "failed", "expired", "cancelled"]);
	const lookupGraceMilliseconds = 5 * 60 * 1000;
	let lookupMissingSince: number | undefined;

	while (true) {
		if (signal?.aborted) throw new Error("Batch cancelled.");

		let batch: BatchObject;

		try {
			batch = await client.batch.getBatches({ id: batchIdentifier });
			lookupMissingSince = undefined;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const isMissing = message.includes("not found") || message.includes("404");

			if (!isMissing) throw error;

			lookupMissingSince ??= Date.now();

			if (Date.now() - lookupMissingSince > lookupGraceMilliseconds) {
				await updatePackageState(packageIdentifier, (currentState) => {
					currentState.batchStatus = "failed";
				});

				throw error;
			}

			await updatePackageState(packageIdentifier, (currentState) => {
				currentState.batchStatus = "validating";
				currentState.currentStep = "Waiting for the batch to become available";
			});

			await delay(Math.max(5, settings.batchPollIntervalSeconds) * 1000, signal);
			continue;
		}

		await updatePackageState(packageIdentifier, (currentState) => {
			currentState.status = "writing";
			currentState.error = undefined;
			currentState.batchStatus = batch.status;
			currentState.currentStep = `Batch ${batch.status} (${batch.requestCounts.completed}/${batch.requestCounts.total})`;

			if (batch.status === "completed" && currentState.batchCostRecorded !== true) {
				const batchCost = batch.usage?.cost ?? 0;
				const documentCount = Math.max(1, currentState.documents.length);

				currentState.costUsd += batchCost;
				currentState.batchCostRecorded = true;

				for (const document of currentState.documents) {
					document.costUsd += batchCost / documentCount;
				}
			}
		});

		if (terminalStatuses.has(batch.status)) {
			if (batch.status !== "completed") {
				throw new Error(`Batch ${batch.status}: ${batch.error?.message ?? "unknown error"}`);
			}

			return;
		}

		await delay(Math.max(5, settings.batchPollIntervalSeconds) * 1000, signal);
	}
};

const readBatchResults = async (packageIdentifier: string): Promise<Map<string, BatchPartPayload>> => {
	const state = await readPackageState(packageIdentifier);
	const batchIdentifier = state.batchIdentifier;

	if (!batchIdentifier) throw new Error("No batch identifier is stored for this package.");

	const client = getOpenRouterClient();
	const payloads = new Map<string, BatchPartPayload>();
	let cursor: string | undefined;
	let previousCursor: string | undefined;

	while (true) {
		const page = await client.batch.getResults({
			id: batchIdentifier,
			limit: 1000,
			cursor
		});

		for (const row of page.result.data) {
			if (row.error) {
				logger.warn(`Batch row ${row.customId} failed: ${row.error.message}`);
				continue;
			}

			const body = row.response?.body as BatchChatCompletionBody | undefined;
			const content = body?.choices?.[0]?.message?.content;

			if (typeof content !== "string") {
				logger.warn(`Batch row ${row.customId} returned no content.`);
				continue;
			}

			try {
				const parsed = JSON.parse(content) as BatchPartPayload;

				if (typeof parsed.markdown !== "string") {
					logger.warn(`Batch row ${row.customId} returned invalid JSON.`);
					continue;
				}

				payloads.set(row.customId, {
					markdown: parsed.markdown,
					questions: Array.isArray(parsed.questions) ? parsed.questions : []
				});
			} catch {
				logger.warn(`Batch row ${row.customId} returned unreadable JSON.`);
			}
		}

		if (!page.result.hasMore || !page.result.nextCursor) break;

		previousCursor = cursor;
		cursor = page.result.nextCursor;

		if (cursor === previousCursor) break;
	}

	return payloads;
};

const writeBatchDocuments = async (
	packageIdentifier: string,
	payloads: Map<string, BatchPartPayload>
): Promise<Question[]> => {
	const state = await readPackageState(packageIdentifier);
	const requestMap = state.batchRequestMap ?? {};
	const directory = outputDirectory(packageIdentifier);
	const createdQuestions: Question[] = [];

	await ensureDirectory(directory);

	const documentsWithParts: Array<{
		document: DocumentState;
		parts: Array<{ partNumber: number; payload: BatchPartPayload }>;
	}> = [];

	for (const document of state.documents) {
		const descriptions = Object.values(requestMap)
			.filter((description) => description.documentIdentifier === document.identifier);
		const expectedPartCount = descriptions.reduce((maximum, description) => {
			return Math.max(maximum, description.partCount);
		}, 0);
		const parts: Array<{ partNumber: number; payload: BatchPartPayload }> = [];

		for (const [customId, description] of Object.entries(requestMap)) {
			if (description.documentIdentifier !== document.identifier) continue;

			const payload = payloads.get(customId);
			if (payload) parts.push({ partNumber: description.partNumber, payload });
		}

		parts.sort((first, second) => first.partNumber - second.partNumber);

		const hasEveryPart = parts.every((part, index) => part.partNumber === index + 1);

		if (expectedPartCount === 0 || parts.length !== expectedPartCount || !hasEveryPart) {
			throw new Error(`Batch results are incomplete for ${document.filename}: received ${parts.length} of ${expectedPartCount} parts.`);
		}

		documentsWithParts.push({ document, parts });
	}

	for (const { document, parts } of documentsWithParts) {
		const markdown = parts.map((part) => part.payload.markdown.trim()).join("\n\n");
		await writeFile(path.join(directory, outputFilename(document)), `${markdown}\n`, "utf8");

		document.writingStatus = "completed";

		for (const part of parts) {
			for (const question of part.payload.questions) {
				if (typeof question.question !== "string" || question.question.trim().length === 0) continue;

				const identifier = makeQuestionIdentifier(
					packageIdentifier,
					document.identifier,
					"batch",
					question.question.trim()
				);

				const questions = await readQuestions(packageIdentifier);
				if (questions.some((candidate) => candidate.identifier === identifier)) continue;

				const createdQuestion = await createQuestion(packageIdentifier, {
					identifier,
					documentIdentifier: document.identifier,
					pageNumber: 0,
					kind: "writing",
					question: question.question.trim(),
					context: `Document: ${document.filename}\n\n${question.context ?? ""}`.trim()
				});

				if (createdQuestion.status === "open") createdQuestions.push(createdQuestion);
			}
		}
	}

	await writePackageState(state);

	return createdQuestions;
};

export const runBatchWriting = async (
	packageIdentifier: string,
	signal?: AbortSignal
): Promise<void> => {
	const state = await readPackageState(packageIdentifier);
	const settings = await readSettings();
	const prompts = await readPrompts();
	const prompt = prompts.find((candidate) => candidate.identifier === state.promptIdentifier)
		?? prompts.find((candidate) => candidate.phase === "writing" && candidate.isDefault)
		?? prompts.find((candidate) => candidate.phase === "writing");

	if (!prompt) throw new Error("No writing prompt is configured.");

	const failedBatchStatuses = new Set(["failed", "expired", "cancelled"]);
	const mustResubmit = state.batchIdentifier === undefined
		|| (state.batchStatus !== undefined && failedBatchStatuses.has(state.batchStatus));

	if (mustResubmit) {
		if (state.batchIdentifier) {
			await updatePackageState(packageIdentifier, (currentState) => {
				currentState.batchIdentifier = undefined;
				currentState.batchStatus = undefined;
				currentState.batchRequestMap = undefined;
			});
		}

		await createBatch(state, prompt, settings.writingModel);
	}

	await updatePackageState(packageIdentifier, (currentState) => {
		currentState.status = "writing";
		currentState.error = undefined;

		if (!currentState.currentStep) currentState.currentStep = "Waiting for batch results";
	});

	await waitForBatch(packageIdentifier, signal);

	let createdQuestions: Question[];

	try {
		const payloads = await readBatchResults(packageIdentifier);
		createdQuestions = await writeBatchDocuments(packageIdentifier, payloads);
	} catch (error) {
		await updatePackageState(packageIdentifier, (currentState) => {
			currentState.batchStatus = "failed";
		});

		throw error;
	}

	const finalState = await readPackageState(packageIdentifier);
	finalState.error = undefined;

	if (createdQuestions.length > 0) {
		finalState.status = "questions";
		finalState.currentStep = "Batch writing completed; waiting for answers";
		await writePackageState(finalState);

		await appendPackageLog(packageIdentifier, {
			event: "batch_waiting_for_input",
			questionCount: createdQuestions.length
		});

		return;
	}

	finalState.status = "completed";
	finalState.currentStep = "Writing completed";
	await writePackageState(finalState);

	await appendPackageLog(packageIdentifier, {
		event: "batch_completed",
		documentCount: finalState.documents.length,
		costUsd: finalState.costUsd
	});
};

export const runBatchRevision = async (
	packageIdentifier: string,
	signal?: AbortSignal
): Promise<void> => {
	const state = await readPackageState(packageIdentifier);
	const settings = await readSettings();
	const prompts = await readPrompts();
	const questions = await readQuestions(packageIdentifier);
	const answeredQuestions = questions.filter((question) => question.status === "answered" || question.status === "dismissed");

	const prompt = prompts.find((candidate) => candidate.identifier === state.promptIdentifier)
		?? prompts.find((candidate) => candidate.phase === "writing" && candidate.isDefault)
		?? prompts.find((candidate) => candidate.phase === "writing");

	if (!prompt) throw new Error("No writing prompt is configured.");

	if (answeredQuestions.length === 0) {
		state.status = "completed";
		state.error = undefined;
		state.currentStep = "Writing completed";
		await writePackageState(state);
		return;
	}

	state.status = "writing";
	state.error = undefined;
	state.currentStep = "Applying answers to the batch drafts";
	await writePackageState(state);

	for (const document of state.documents) {
		if (signal?.aborted) throw new Error("Revision cancelled.");

		const documentQuestions = answeredQuestions.filter((question) => question.documentIdentifier === document.identifier);
		const draftPath = path.join(outputDirectory(packageIdentifier), outputFilename(document));

		let draft = "";

		try {
			draft = await readFile(draftPath, "utf8");
		} catch {
			draft = "";
		}

		if (draft.length === 0) continue;

		const fullOcr = await readFullOcr(packageIdentifier, document.identifier);
		const answersText = documentQuestions.map((question) => {
			const answer = question.status === "dismissed"
				? "The user dismissed this question. Keep the draft cautious and do not invent facts."
				: (question.answer ?? "");

			return `Question: ${question.question}\nAnswer: ${answer}`;
		}).join("\n\n");

		const result = await completeContentChat({
			model: settings.writingModel,
			system: `${prompt.content}

You are revising an existing Markdown course draft after the user answered OCR questions.
You cannot call tools in this step. Ignore every instruction above about write_document, ask_user, read_ocr_page, read_document, or finish.
Return only the requested JSON object with the full revised Markdown in "markdown".
Keep everything that is correct. Apply the answers precisely. Do not invent facts. Do not mention the revision.`,
			content: [
				{
					type: "text",
					text: `Document: ${document.filename}

User answers:
${answersText}

OCR source:
${fullOcr.slice(0, config.maximumPageCharacters * 3)}

Current draft:
${draft.slice(0, config.maximumPageCharacters * 3)}`
				}
			],
			responseFormat: jsonSchemaFormat(
				"course_revision",
				"Full revised Markdown course.",
				revisionSchema
			),
			temperature: 0.2,
			maxTokens: 16000,
			timeoutMilliseconds: 300000,
			signal
		});

		let revisedMarkdown: string;

		try {
			revisedMarkdown = (JSON.parse(result.content) as { markdown?: string }).markdown ?? "";
		} catch {
			throw new Error(`The revision for ${document.filename} returned invalid JSON.`);
		}

		if (revisedMarkdown.trim().length === 0) {
			throw new Error(`The revision for ${document.filename} returned an empty document.`);
		}

		await writeFile(draftPath, `${revisedMarkdown.trim()}\n`, "utf8");

		await updatePackageState(packageIdentifier, (currentState) => {
			currentState.costUsd += result.usage.costUsd;

			const currentDocument = currentState.documents.find((candidate) => candidate.identifier === document.identifier);
			if (currentDocument) currentDocument.costUsd += result.usage.costUsd;
		});
	}

	const finalState = await readPackageState(packageIdentifier);
	finalState.status = "completed";
	finalState.error = undefined;
	finalState.currentStep = "Writing completed";
	await writePackageState(finalState);

	await appendPackageLog(packageIdentifier, {
		event: "batch_revision_completed",
		questionCount: answeredQuestions.length,
		costUsd: finalState.costUsd
	});
};
