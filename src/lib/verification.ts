import { readFile } from "node:fs/promises";
import path from "node:path";

import type { ChatContentItems } from "@openrouter/sdk/models";

import { logger } from "./logger.ts";
import { completeContentChat, jsonSchemaFormat } from "./openrouter.ts";
import { readOcrPage } from "./ocr.ts";
import { makeQuestionIdentifier } from "./questions.ts";
import {
	appendPackageLog,
	pageAssetDirectory,
	readPackageState,
	readPrompts,
	readQuestions,
	readSettings,
	updateQuestions,
	writeJson,
	writePackageState,
	packageDirectory
} from "./storage.ts";
import type {
	PackageState,
	Question,
	VerificationPageResult,
	VerificationResult
} from "./types.ts";

interface AuditDoubt {
	question: string;
	context: string;
	severity: "low" | "medium" | "high";
};

interface AuditResponse {
	doubts: AuditDoubt[];
};

const flagQuestions: Record<string, string> = {
	empty: "The OCR text for this page is empty. What does this page contain?",
	missing: "The OCR result for this page is missing. Should it be reprocessed?",
	replacement_character: "The OCR contains unreadable characters. Can you confirm the missing text?",
	very_short: "This page contains very little text. Is it mostly a visual page?",
	repeated_lines: "The OCR repeats several lines. Which version is correct?",
	low_text_ratio: "The OCR text looks noisy or garbled. Can you confirm the content?",
	too_short: "The OCR text is extremely short. Is this expected?"
};

export const detectOcrFlags = (text: string, imageCount: number): string[] => {
	const flags: string[] = [];
	const trimmedText = text.trim();

	if (trimmedText.length === 0) flags.push("empty");
	if (trimmedText.includes("\uFFFD")) flags.push("replacement_character");
	if (trimmedText.length < 80 && imageCount > 0) flags.push("very_short");
	if (trimmedText.length > 0 && trimmedText.length < 20) flags.push("too_short");

	const meaningfulLines = trimmedText
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 20);

	const lineCounts = new Map<string, number>();

	for (const line of meaningfulLines) {
		lineCounts.set(line, (lineCounts.get(line) ?? 0) + 1);
	}

	if ([...lineCounts.values()].some((count) => count >= 3)) flags.push("repeated_lines");

	const compactText = trimmedText.replaceAll(/\s/g, "");
	const alphanumericCount = compactText.match(/[\p{L}\p{N}]/gu)?.length ?? 0;

	if (compactText.length > 100 && alphanumericCount / compactText.length < 0.35) {
		flags.push("low_text_ratio");
	}

	return flags;
};

const auditSchema = {
	type: "object",
	additionalProperties: false,
	required: ["doubts"],
	properties: {
		doubts: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["question", "context", "severity"],
				properties: {
					question: {
						type: "string"
					},
					context: {
						type: "string"
					},
					severity: {
						type: "string",
						enum: ["low", "medium", "high"]
					}
				}
			}
		}
	}
};

const buildImageContent = async (
	packageIdentifier: string,
	documentIdentifier: string,
	images: Array<{ filename: string; mediaType: string; url?: string }>
): Promise<ChatContentItems[]> => {
	const content: ChatContentItems[] = [];
	const assetDirectory = pageAssetDirectory(packageIdentifier, documentIdentifier);

	for (const image of images.slice(0, 4)) {
		if (image.url) {
			content.push({
				type: "image_url",
				imageUrl: {
					url: image.url,
					detail: "high"
				}
			});
			continue;
		}

		if (!image.filename) continue;

		try {
			const bytes = await readFile(path.join(assetDirectory, image.filename));
			content.push({
				type: "image_url",
				imageUrl: {
					url: `data:${image.mediaType};base64,${bytes.toString("base64")}`,
					detail: "high"
				}
			});
		} catch {
			// The image is optional for the audit.
		}
	}

	return content;
};

const auditPage = async (
	packageIdentifier: string,
	model: string,
	documentIdentifier: string,
	documentName: string,
	pageNumber: number,
	text: string,
	images: Array<{ filename: string; mediaType: string; url?: string }>,
	prompt: string,
	signal?: AbortSignal
): Promise<{ doubts: AuditDoubt[]; costUsd: number }> => {
	const imageContent = await buildImageContent(packageIdentifier, documentIdentifier, images);

	if (imageContent.length === 0 && text.trim().length === 0) {
		return { doubts: [], costUsd: 0 };
	}

	const content: ChatContentItems[] = [
		{
			type: "text",
			text: `${prompt}\n\nDocument: ${documentName}\nPage: ${pageNumber}\n\nOCR text:\n${text.slice(0, 30000)}`
		},
		...imageContent
	];

	const result = await completeContentChat({
		model,
		system: prompt,
		content,
		responseFormat: jsonSchemaFormat(
			"page_audit",
			"Real OCR doubts for one page.",
			auditSchema
		),
		temperature: 0,
		maxTokens: 1500,
		timeoutMilliseconds: 180000,
		signal
	});

	let parsed: AuditResponse;

	try {
		parsed = JSON.parse(result.content) as AuditResponse;
	} catch {
		logger.warn(`Verification: invalid audit JSON for ${documentName} page ${pageNumber}.`);
		return { doubts: [], costUsd: result.usage.costUsd };
	}

	if (!Array.isArray(parsed.doubts)) {
		return { doubts: [], costUsd: result.usage.costUsd };
	}

	const doubts = parsed.doubts
		.filter((doubt) => typeof doubt.question === "string" && doubt.question.trim().length > 0)
		.map((doubt) => ({
			question: doubt.question.trim(),
			context: typeof doubt.context === "string" ? doubt.context.trim() : "",
			severity: doubt.severity === "high" || doubt.severity === "medium" ? doubt.severity : "low" as const
		}));

	return {
		doubts,
		costUsd: result.usage.costUsd
	};
};

const buildQuestion = (
	state: PackageState,
	documentIdentifier: string,
	documentName: string,
	pageNumber: number,
	kind: "ocr" | "verification",
	question: string,
	context: string,
	options?: string[]
): Question => {
	const identifier = makeQuestionIdentifier(
		state.identifier,
		documentIdentifier,
		String(pageNumber),
		kind,
		question
	);

	return {
		identifier,
		documentIdentifier,
		pageNumber,
		kind,
		question,
		context: context.slice(0, 2000),
		options,
		status: "open",
		createdAt: new Date().toISOString()
	};
};

export const runVerificationForPackage = async (
	packageIdentifier: string,
	signal?: AbortSignal
): Promise<void> => {
	const state = await readPackageState(packageIdentifier);
	const settings = await readSettings();
	const prompts = await readPrompts();
	const verificationPrompt = prompts.find((prompt) => prompt.phase === "verification" && prompt.isDefault)
		?? prompts.find((prompt) => prompt.phase === "verification");

	const existingQuestions = await readQuestions(packageIdentifier);
	const knownQuestionIdentifiers = new Set(existingQuestions.map((question) => question.identifier));

	state.status = "verification";
	state.error = undefined;
	state.currentStep = "Verifying OCR";
	await writePackageState(state);

	await appendPackageLog(packageIdentifier, {
		event: "verification_started",
		llmAudit: state.enableLlmAudit
	});

	try {
		for (const document of state.documents) {
			if (signal?.aborted) throw new Error("Verification cancelled.");
			if (document.verificationStatus === "completed") continue;

			document.verificationStatus = "running";
			await writePackageState(state);

			const pageResults: VerificationPageResult[] = [];
			const questionIdentifiers: string[] = [];

			for (let pageNumber = 1; pageNumber <= document.pageCount; pageNumber++) {
				if (signal?.aborted) throw new Error("Verification cancelled.");

				const page = await readOcrPage(packageIdentifier, document.identifier, pageNumber);
				const text = page?.text ?? "";
				const images = page?.images ?? [];
				const flags = page ? detectOcrFlags(text, images.length) : ["missing"];
				const pageResult: VerificationPageResult = {
					pageNumber,
					flags
				};

				const pageQuestions: Question[] = [];

				for (const flag of flags) {
					const questionText = flagQuestions[flag];
					if (!questionText) continue;

					pageQuestions.push(buildQuestion(
						state,
						document.identifier,
						document.filename,
						pageNumber,
						flag === "missing" ? "ocr" : "verification",
						questionText,
						`Flags: ${flags.join(", ")}\n\n${text.slice(0, 1500)}`
					));
				}

				if (state.enableLlmAudit && verificationPrompt && flags.length > 0) {
					try {
						const audit = await auditPage(
							packageIdentifier,
							settings.verificationModel,
							document.identifier,
							document.filename,
							pageNumber,
							text,
							images,
							verificationPrompt.content,
							signal
						);

						document.costUsd += audit.costUsd;
						state.costUsd += audit.costUsd;
						pageResult.audit = { doubts: audit.doubts };

						for (const doubt of audit.doubts) {
							pageQuestions.push(buildQuestion(
								state,
								document.identifier,
								document.filename,
								pageNumber,
								"verification",
								doubt.question,
								doubt.context || text.slice(0, 1500)
							));
						}
					} catch (error) {
						logger.warn(`Verification: audit failed for ${document.filename} page ${pageNumber}.`, error);
					}
				}

				const newQuestions: Question[] = [];

				for (const question of pageQuestions) {
					if (knownQuestionIdentifiers.has(question.identifier)) continue;

					knownQuestionIdentifiers.add(question.identifier);
					newQuestions.push(question);
					questionIdentifiers.push(question.identifier);
				}

				if (newQuestions.length > 0) {
					await updateQuestions(packageIdentifier, (currentQuestions) => {
						const currentIdentifiers = new Set(currentQuestions.map((question) => question.identifier));

						for (const question of newQuestions) {
							if (!currentIdentifiers.has(question.identifier)) currentQuestions.push(question);
						}
					});
				}

				pageResults.push(pageResult);
			}

			const verificationResult: VerificationResult = {
				documentIdentifier: document.identifier,
				pages: pageResults,
				questionIdentifiers,
				createdAt: new Date().toISOString()
			};

			await writeJson(path.join(packageDirectory(packageIdentifier), "verification", `${document.identifier}.json`), verificationResult);

			document.verificationStatus = "completed";
			await writePackageState(state);

			await appendPackageLog(packageIdentifier, {
				event: "verification_document_completed",
				documentIdentifier: document.identifier,
				questionCount: questionIdentifiers.length,
				pageCount: document.pageCount
			});
		}

		state.currentStep = "Verification completed";
		await writePackageState(state);

		await appendPackageLog(packageIdentifier, {
			event: "verification_completed",
			openQuestionCount: (await readQuestions(packageIdentifier)).filter((question) => question.status === "open").length
		});
	} catch (error) {
		for (const document of state.documents) {
			if (document.verificationStatus === "running") document.verificationStatus = "failed";
		}

		state.status = "failed";
		state.error = error instanceof Error ? error.message : String(error);
		state.currentStep = "Verification failed";
		await writePackageState(state);

		throw error;
	}
};

export const readVerificationResult = async (
	packageIdentifier: string,
	documentIdentifier: string
): Promise<VerificationResult | undefined> => {
	try {
		const content = await readFile(path.join(packageDirectory(packageIdentifier), "verification", `${documentIdentifier}.json`), "utf8");
		return JSON.parse(content) as VerificationResult;
	} catch {
		return undefined;
	}
};
