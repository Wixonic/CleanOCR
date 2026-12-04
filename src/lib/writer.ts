import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { config } from "../config.ts";
import { runWithConcurrency } from "./concurrency.ts";
import { logger } from "./logger.ts";
import { buildFunctionTool, completeAgentChat } from "./openrouter.ts";
import { readFullOcr, readOcrPage } from "./ocr.ts";
import { createQuestion, makeQuestionIdentifier } from "./questions.ts";
import {
	appendPackageLog,
	ensureDirectory,
	outputDirectory,
	packageDirectory,
	readPackageState,
	readPrompts,
	readQuestions,
	readSettings,
	sanitizeFilename,
	updatePackageState,
	writeJson,
	writePackageState
} from "./storage.ts";
import type {
	AgentMessage,
	AgentToolCall,
	DocumentState,
	PackageState,
	PromptDefinition,
	Question,
	WritingSession
} from "./types.ts";

export interface WritingProgress {
	documentIdentifier: string;
	writtenDocuments: string[];
};

interface ToolExecutionContext {
	packageIdentifier: string;
	state: PackageState;
	document: DocumentState;
};

interface ToolExecution {
	result: string;
	pendingQuestion?: Question;
	finished?: boolean;
	writtenDocument?: string;
};

const writingTools = [
	buildFunctionTool(
		"list_documents",
		"List the source documents in this package with their identifiers and page counts.",
		{
			type: "object",
			properties: {},
			additionalProperties: false
		}
	),
	buildFunctionTool(
		"read_ocr_page",
		"Read the OCR text of one page. Page numbers start at 1.",
		{
			type: "object",
			properties: {
				documentIdentifier: {
					type: "string",
					description: "Identifier returned by list_documents."
				},
				pageNumber: {
					type: "integer",
					minimum: 1,
					description: "Page number, starting at 1."
				}
			},
			required: ["documentIdentifier", "pageNumber"],
			additionalProperties: false
		}
	),
	buildFunctionTool(
		"read_document",
		"Read the full OCR text of a source document. Prefer read_ocr_page for very long documents.",
		{
			type: "object",
			properties: {
				documentIdentifier: {
					type: "string",
					description: "Identifier returned by list_documents."
				}
			},
			required: ["documentIdentifier"],
			additionalProperties: false
		}
	),
	buildFunctionTool(
		"write_document",
		"Save a complete Markdown document. The filename must end with .md.",
		{
			type: "object",
			properties: {
				filename: {
					type: "string",
					description: "Short descriptive filename, for example course.md."
				},
				title: {
					type: "string",
					description: "Human-readable title."
				},
				content: {
					type: "string",
					description: "Full Markdown content. Never use placeholders."
				}
			},
			required: ["filename", "title", "content"],
			additionalProperties: false
		}
	),
	buildFunctionTool(
		"ask_user",
		"Ask the user a question when the OCR is ambiguous or incomplete. This pauses the run until the user answers.",
		{
			type: "object",
			properties: {
				question: {
					type: "string",
					description: "One precise question."
				},
				context: {
					type: "string",
					description: "The OCR excerpt or explanation needed to answer."
				},
				options: {
					type: "array",
					items: {
						type: "string"
					},
					description: "Optional suggested answers."
				}
			},
			required: ["question", "context"],
			additionalProperties: false
		}
	),
	buildFunctionTool(
		"finish",
		"Finish writing for this source document. Call it only after every document has been saved.",
		{
			type: "object",
			properties: {
				summary: {
					type: "string",
					description: "Short summary of what was written."
				}
			},
			required: ["summary"],
			additionalProperties: false
		}
	)
];

const sessionPath = (packageIdentifier: string, documentIdentifier: string): string => {
	return path.join(packageDirectory(packageIdentifier), "sessions", `${documentIdentifier}.json`);
};

const readSession = async (packageIdentifier: string, documentIdentifier: string): Promise<WritingSession | undefined> => {
	try {
		const content = await readFile(sessionPath(packageIdentifier, documentIdentifier), "utf8");
		return JSON.parse(content) as WritingSession;
	} catch {
		return undefined;
	}
};

const saveSession = async (packageIdentifier: string, session: WritingSession): Promise<void> => {
	await writeJson(sessionPath(packageIdentifier, session.documentIdentifier), session);
};

const parseArguments = (toolCall: AgentToolCall): Record<string, unknown> => {
	try {
		const parsed = JSON.parse(toolCall.arguments) as unknown;
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// The model may send invalid JSON; return an empty object and let the tool report it.
	}

	return {};
};

const readString = (argumentsObject: Record<string, unknown>, key: string): string => {
	const value = argumentsObject[key];
	return typeof value === "string" ? value : "";
};

const readNumber = (argumentsObject: Record<string, unknown>, key: string): number => {
	const value = argumentsObject[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
};

const readStringArray = (argumentsObject: Record<string, unknown>, key: string): string[] | undefined => {
	const value = argumentsObject[key];

	if (!Array.isArray(value)) return undefined;

	const strings = value.filter((item): item is string => typeof item === "string");
	return strings.length > 0 ? strings : undefined;
};

const buildSystemPrompt = (prompt: PromptDefinition, state: PackageState, document: DocumentState): string => {
	return `${prompt.content}

Tool usage:
- list_documents: list every source document with its identifier and page count.
- read_ocr_page: read one page of OCR text. Page numbers start at 1.
- read_document: read the full OCR text of one document.
- write_document: save a complete Markdown document. The filename must end with .md. Never use placeholders.
- ask_user: ask one precise question when the OCR is ambiguous or incomplete. The run pauses until the user answers. Use the answer you receive as a tool result.
- finish: call it only after every document for this source has been saved.

Current package: ${state.name}
Current source document: ${document.filename} (${document.pageCount} pages)
Processing mode: ${state.mode}

Work carefully. The OCR is the only source of truth. Do not invent facts. If a detail is uncertain and matters for the course, ask the user.`;
};

const buildInitialUserPrompt = (
	state: PackageState,
	document: DocumentState,
	questions: Question[]
): string => {
	const otherDocuments = state.documents
		.filter((candidate) => candidate.identifier !== document.identifier)
		.map((candidate) => `- ${candidate.filename} (${candidate.pageCount} pages, id: ${candidate.identifier})`);

	const otherDocumentText = otherDocuments.length > 0
		? `\n\nThe package also contains these source documents:\n${otherDocuments.join("\n")}`
		: "";

	const answeredQuestions = questions.filter((question) => {
		return question.documentIdentifier === document.identifier && question.status !== "open";
	});

	const answersText = answeredQuestions.length > 0
		? `\n\nAnswers to earlier questions about this source document:\n${answeredQuestions.map((question) => {
			const answer = question.status === "dismissed"
				? "The user dismissed this question. Do not invent facts; omit or clearly mark the uncertain part."
				: (question.answer ?? "");

			return `Question: ${question.question}\nContext: ${question.context}\nAnswer: ${answer}`;
		}).join("\n\n")}`
		: "";

	return `Write the complete Markdown course for this source document.

Package: ${state.name}
Source document: ${document.filename}
Pages: ${document.pageCount}
Document identifier: ${document.identifier}${otherDocumentText}${answersText}

Read the OCR pages first. Cover every concept, formula, definition, example, and procedure. Remove OCR artifacts but keep the substance. When the document is saved, call finish.`;
};

const writeDocumentFile = async (
	packageIdentifier: string,
	filename: string,
	title: string,
	content: string
): Promise<string> => {
	const baseFilename = filename.trim().toLowerCase().endsWith(".md") ? filename.trim() : `${filename.trim()}.md`;
	const sanitizedFilename = sanitizeFilename(baseFilename);
	const finalFilename = sanitizedFilename.toLowerCase().endsWith(".md") ? sanitizedFilename : `${sanitizedFilename}.md`;
	const directory = outputDirectory(packageIdentifier);

	await ensureDirectory(directory);

	let markdown = content.trim();

	if (title.trim().length > 0 && !markdown.startsWith("# ")) {
		markdown = `# ${title.trim()}\n\n${markdown}`;
	}

	await writeFile(path.join(directory, finalFilename), `${markdown}\n`, "utf8");
	return finalFilename;
};

const executeTool = async (context: ToolExecutionContext, toolCall: AgentToolCall): Promise<ToolExecution> => {
	const argumentsObject = parseArguments(toolCall);

	switch (toolCall.name) {
		case "list_documents": {
			return {
				result: JSON.stringify({
					documents: context.state.documents.map((document) => ({
						identifier: document.identifier,
						filename: document.filename,
						pageCount: document.pageCount,
						ocrStatus: document.ocrStatus
					}))
				})
			};
		}

		case "read_ocr_page": {
			const documentIdentifier = readString(argumentsObject, "documentIdentifier");
			const pageNumber = Math.trunc(readNumber(argumentsObject, "pageNumber"));

			if (!documentIdentifier || pageNumber < 1) {
				return { result: JSON.stringify({ error: "documentIdentifier and pageNumber are required." }) };
			}

			const document = context.state.documents.find((candidate) => candidate.identifier === documentIdentifier);
			if (!document) {
				return { result: JSON.stringify({ error: `Unknown document: ${documentIdentifier}` }) };
			}

			if (pageNumber > document.pageCount) {
				return { result: JSON.stringify({ error: `Page ${pageNumber} does not exist; the document has ${document.pageCount} pages.` }) };
			}

			const page = await readOcrPage(context.packageIdentifier, documentIdentifier, pageNumber);

			if (!page) {
				return { result: JSON.stringify({ error: `No OCR text for page ${pageNumber}.` }) };
			}

			return {
				result: page.text.length > config.maximumPageCharacters
					? `${page.text.slice(0, config.maximumPageCharacters)}\n\n[Truncated after ${config.maximumPageCharacters} characters.]`
					: page.text
			};
		}

		case "read_document": {
			const documentIdentifier = readString(argumentsObject, "documentIdentifier");
			const document = context.state.documents.find((candidate) => candidate.identifier === documentIdentifier);

			if (!document) {
				return { result: JSON.stringify({ error: `Unknown document: ${documentIdentifier}` }) };
			}

			const fullText = await readFullOcr(context.packageIdentifier, documentIdentifier);
			const maximumCharacters = config.maximumPageCharacters * 2;

			if (fullText.length === 0) {
				return { result: JSON.stringify({ error: "No OCR text is available for this document." }) };
			}

			return {
				result: fullText.length > maximumCharacters
					? `${fullText.slice(0, maximumCharacters)}\n\n[Truncated after ${maximumCharacters} characters. Use read_ocr_page for the remaining pages.]`
					: fullText
			};
		}

		case "write_document": {
			const filename = readString(argumentsObject, "filename");
			const title = readString(argumentsObject, "title");
			const content = readString(argumentsObject, "content");

			if (!filename || !content.trim()) {
				return { result: JSON.stringify({ error: "filename and content are required." }) };
			}

			const writtenFilename = await writeDocumentFile(context.packageIdentifier, filename, title, content);

			return {
				result: JSON.stringify({ saved: true, filename: writtenFilename }),
				writtenDocument: writtenFilename
			};
		}

		case "ask_user": {
			const question = readString(argumentsObject, "question");
			const questionContext = readString(argumentsObject, "context");
			const options = readStringArray(argumentsObject, "options");

			if (!question.trim()) {
				return { result: JSON.stringify({ error: "question is required." }) };
			}

			const createdQuestion = await createQuestion(context.packageIdentifier, {
				identifier: makeQuestionIdentifier(
					context.packageIdentifier,
					context.document.identifier,
					"writing",
					question.trim()
				),
				documentIdentifier: context.document.identifier,
				pageNumber: 0,
				kind: "writing",
				question: question.trim(),
				context: `Document: ${context.document.filename}\n\n${questionContext}`.trim(),
				options
			});

			return {
				result: JSON.stringify({ pending: true, questionIdentifier: createdQuestion.identifier }),
				pendingQuestion: createdQuestion
			};
		}

		case "finish": {
			const summary = readString(argumentsObject, "summary");
			return {
				result: JSON.stringify({ finished: true, summary }),
				finished: true
			};
		}

		default: {
			return { result: JSON.stringify({ error: `Unknown tool: ${toolCall.name}` }) };
		}
	}
};

const createSession = (
	state: PackageState,
	document: DocumentState,
	prompt: PromptDefinition,
	questions: Question[]
): WritingSession => ({
	documentIdentifier: document.identifier,
	messages: [
		{
			role: "system",
			content: buildSystemPrompt(prompt, state, document)
		},
		{
			role: "user",
			content: buildInitialUserPrompt(state, document, questions)
		}
	],
	pendingQuestions: [],
	finished: false,
	writtenDocuments: []
});

const resolvePendingQuestions = async (
	packageIdentifier: string,
	session: WritingSession
): Promise<boolean> => {
	if (session.pendingQuestions.length === 0) return true;

	const questions = await readQuestions(packageIdentifier);
	const pendingQuestions = session.pendingQuestions;
	const stillOpen = pendingQuestions.some((pending) => {
		const question = questions.find((candidate) => candidate.identifier === pending.questionIdentifier);
		return !question || question.status === "open";
	});

	if (stillOpen) return false;

	for (const pending of pendingQuestions) {
		const question = questions.find((candidate) => candidate.identifier === pending.questionIdentifier);
		const answer = question?.status === "dismissed"
			? "The user dismissed this question. Continue without inventing facts; mark uncertain content clearly."
			: (question?.answer ?? "");

		session.messages.push({
			role: "tool",
			toolCallId: pending.toolCallId,
			content: JSON.stringify({ answer })
		});
	}

	session.pendingQuestions = [];
	await saveSession(packageIdentifier, session);

	return true;
};

export const runDocumentWriter = async (
	packageIdentifier: string,
	documentIdentifier: string,
	signal?: AbortSignal
): Promise<"completed" | "waiting"> => {
	const state = await readPackageState(packageIdentifier);
	const document = state.documents.find((candidate) => candidate.identifier === documentIdentifier);

	if (!document) throw new Error(`Document not found: ${documentIdentifier}`);

	const settings = await readSettings();
	const prompts = await readPrompts();
	const prompt = prompts.find((candidate) => candidate.identifier === state.promptIdentifier)
		?? prompts.find((candidate) => candidate.phase === "writing" && candidate.isDefault)
		?? prompts.find((candidate) => candidate.phase === "writing");

	if (!prompt) throw new Error("No writing prompt is configured.");

	const questions = await readQuestions(packageIdentifier);
	const session = await readSession(packageIdentifier, documentIdentifier)
		?? createSession(state, document, prompt, questions);

	if (session.finished) {
		await updatePackageState(packageIdentifier, (currentState) => {
			const currentDocument = currentState.documents.find((candidate) => candidate.identifier === documentIdentifier);
			if (currentDocument) currentDocument.writingStatus = "completed";
		});

		return "completed";
	}

	if (!(await resolvePendingQuestions(packageIdentifier, session))) {
		await updatePackageState(packageIdentifier, (currentState) => {
			currentState.status = "waiting_for_input";
			currentState.currentStep = `Waiting for answers about ${document.filename}`;
		});

		return "waiting";
	}

	await updatePackageState(packageIdentifier, (currentState) => {
		currentState.status = "writing";
		currentState.error = undefined;
		currentState.currentStep = `Writing ${document.filename}`;

		const currentDocument = currentState.documents.find((candidate) => candidate.identifier === documentIdentifier);
		if (currentDocument) currentDocument.writingStatus = "running";
	});

	await appendPackageLog(packageIdentifier, {
		event: "writing_document_started",
		documentIdentifier,
		turns: session.messages.length
	});

	for (let turn = 0; turn < 40; turn++) {
		if (signal?.aborted) throw new Error("Writing cancelled.");

		const result = await completeAgentChat({
			model: settings.writingModel,
			messages: session.messages,
			tools: writingTools,
			toolChoice: "auto",
			temperature: 0.2,
			timeoutMilliseconds: 300000,
			signal
		});

		session.messages.push({
			role: "assistant",
			content: result.content,
			toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined
		});

		await updatePackageState(packageIdentifier, (currentState) => {
			currentState.costUsd += result.usage.costUsd;

			const currentDocument = currentState.documents.find((candidate) => candidate.identifier === documentIdentifier);
			if (currentDocument) currentDocument.costUsd += result.usage.costUsd;
		});

		if (result.toolCalls.length === 0) {
			if (result.content.trim().length === 0) {
				throw new Error("The writing model returned an empty response.");
			}

			session.messages.push({
				role: "user",
				content: "Continue. Use the tools to read pages, write the Markdown document, ask the user if needed, then call finish."
			});

			await saveSession(packageIdentifier, session);
			continue;
		}

		const pendingQuestions: WritingSession["pendingQuestions"] = [];

		for (const toolCall of result.toolCalls) {
			if (signal?.aborted) throw new Error("Writing cancelled.");

			const execution = await executeTool({
				packageIdentifier,
				state,
				document
			}, toolCall);

			if (execution.pendingQuestion) {
				pendingQuestions.push({
					questionIdentifier: execution.pendingQuestion.identifier,
					toolCallId: toolCall.id
				});
			} else if (execution.finished && session.writtenDocuments.length === 0) {
				session.messages.push({
					role: "tool",
					toolCallId: toolCall.id,
					content: JSON.stringify({ error: "Write at least one Markdown document with write_document before calling finish." })
				});
			} else {
				session.messages.push({
					role: "tool",
					toolCallId: toolCall.id,
					content: execution.result
				});
			}

			if (execution.finished && session.writtenDocuments.length > 0) session.finished = true;

			if (execution.writtenDocument && !session.writtenDocuments.includes(execution.writtenDocument)) {
				session.writtenDocuments.push(execution.writtenDocument);
			}
		}

		if (pendingQuestions.length > 0) {
			session.pendingQuestions = pendingQuestions;
			await saveSession(packageIdentifier, session);

			await updatePackageState(packageIdentifier, (currentState) => {
				currentState.status = "waiting_for_input";
				currentState.currentStep = `Waiting for answers about ${document.filename}`;
			});

			await appendPackageLog(packageIdentifier, {
				event: "writing_waiting_for_input",
				documentIdentifier,
				questionCount: pendingQuestions.length
			});

			return "waiting";
		}

		await saveSession(packageIdentifier, session);

		if (session.finished) {
			await updatePackageState(packageIdentifier, (currentState) => {
				const currentDocument = currentState.documents.find((candidate) => candidate.identifier === documentIdentifier);
				if (currentDocument) currentDocument.writingStatus = "completed";

				currentState.currentStep = `Writing completed for ${document.filename}`;
			});

			await appendPackageLog(packageIdentifier, {
				event: "writing_document_completed",
				documentIdentifier,
				documents: session.writtenDocuments
			});

			return "completed";
		}
	}

	throw new Error("The writing agent exceeded the maximum number of turns.");
};

export const runWritingForPackage = async (
	packageIdentifier: string,
	signal?: AbortSignal
): Promise<void> => {
	const state = await readPackageState(packageIdentifier);
	const settings = await readSettings();

	if (state.documents.length === 0) throw new Error("This package has no documents.");

	if (state.mode === "sequential") {
		for (const document of state.documents) {
			const result = await runDocumentWriter(packageIdentifier, document.identifier, signal);
			if (result === "waiting") return;
		}
	} else {
		let waiting = false;

		await runWithConcurrency(state.documents, settings.writingConcurrency, async (document) => {
			if (waiting) return;

			const result = await runDocumentWriter(packageIdentifier, document.identifier, signal);
			if (result === "waiting") waiting = true;
		});

		if (waiting) return;
	}

	const finalState = await readPackageState(packageIdentifier);

	if (finalState.documents.every((document) => document.writingStatus === "completed")) {
		finalState.status = "completed";
		finalState.error = undefined;
		finalState.currentStep = "Writing completed";
		await writePackageState(finalState);

		await appendPackageLog(packageIdentifier, {
			event: "writing_completed",
			documentCount: finalState.documents.length,
			costUsd: finalState.costUsd
		});

		logger.info(`Writing completed for ${finalState.name} ($${finalState.costUsd.toFixed(4)}).`);
	}
};
