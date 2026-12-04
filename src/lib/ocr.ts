import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { BatchObject } from "@openrouter/sdk/models";

import { config } from "../config.ts";
import { runWithConcurrency } from "./concurrency.ts";
import { logger } from "./logger.ts";
import { pageNumberToFilename, readPagePdf, splitPdfIntoPages } from "./pdf.ts";
import {
	appendPackageLog,
	documentDirectory,
	ensureDirectory,
	pageAssetDirectory,
	pageOcrDirectory,
	pagePdfDirectory,
	packageDirectory,
	readPackageState,
	readSettings,
	sanitizeFilename,
	updatePackageState,
	writeJson,
	writePackageState
} from "./storage.ts";
import type {
	DocumentState,
	OcrBatchRequestDescription,
	OcrImage,
	OcrPageResult,
	PackageState,
	Settings,
	UsageState
} from "./types.ts";
import {
	buildNativeOcrBatchBody,
	getOpenRouterClient,
	parseNativeOcrChatBody,
	runOcrPage
} from "./openrouter.ts";

export interface OcrProgress {
	completedPages: number;
	totalPages: number;
	documentIdentifier: string;
	pageNumber: number;
};

export interface OcrOptions {
	signal?: AbortSignal;
	force?: boolean;
	onProgress?: (progress: OcrProgress) => void;
};

export const pageOcrJsonPath = (packageIdentifier: string, documentIdentifier: string, pageNumber: number): string => {
	return path.join(pageOcrDirectory(packageIdentifier, documentIdentifier), `${pageNumberToFilename(pageNumber)}.json`);
};

export const pageOcrMarkdownPath = (packageIdentifier: string, documentIdentifier: string, pageNumber: number): string => {
	return path.join(pageOcrDirectory(packageIdentifier, documentIdentifier), `${pageNumberToFilename(pageNumber)}.md`);
};

export const fullOcrPath = (packageIdentifier: string, documentIdentifier: string): string => {
	return path.join(pageOcrDirectory(packageIdentifier, documentIdentifier), "full.md");
};

export const readOcrPage = async (
	packageIdentifier: string,
	documentIdentifier: string,
	pageNumber: number
): Promise<OcrPageResult | undefined> => {
	try {
		const content = await readFile(pageOcrJsonPath(packageIdentifier, documentIdentifier, pageNumber), "utf8");
		return JSON.parse(content) as OcrPageResult;
	} catch {
		return undefined;
	}
};

export const readFullOcr = async (packageIdentifier: string, documentIdentifier: string): Promise<string> => {
	try {
		return await readFile(fullOcrPath(packageIdentifier, documentIdentifier), "utf8");
	} catch {
		return "";
	}
};

const imageExtension = (mediaType: string): string => {
	if (mediaType.includes("jpeg") || mediaType.includes("jpg")) return "jpg";
	if (mediaType.includes("webp")) return "webp";
	if (mediaType.includes("gif")) return "gif";
	return "png";
};

const saveImages = async (
	packageIdentifier: string,
	documentIdentifier: string,
	pageNumber: number,
	images: Awaited<ReturnType<typeof runOcrPage>>["images"]
): Promise<OcrImage[]> => {
	if (images.length === 0) return [];

	const assetDirectory = pageAssetDirectory(packageIdentifier, documentIdentifier);
	await ensureDirectory(assetDirectory);

	const storedImages: OcrImage[] = [];

	for (let imageIndex = 0; imageIndex < images.length; imageIndex++) {
		const image = images[imageIndex];
		if (!image) continue;

		const extension = imageExtension(image.mediaType);
		const filename = `${pageNumberToFilename(pageNumber)}-image-${String(imageIndex + 1).padStart(2, "0")}.${extension}`;

		if (image.base64) {
			await writeFile(path.join(assetDirectory, filename), Buffer.from(image.base64, "base64"));
			storedImages.push({
				filename,
				mediaType: image.mediaType
			});
			continue;
		}

		if (image.url) {
			storedImages.push({
				filename: "",
				mediaType: image.mediaType,
				url: image.url
			});
		}
	}

	return storedImages;
};

const writeFullMarkdown = async (state: PackageState, document: DocumentState): Promise<void> => {
	const parts: string[] = [`# ${document.filename}`, ""];

	for (let pageNumber = 1; pageNumber <= document.pageCount; pageNumber++) {
		const page = await readOcrPage(state.identifier, document.identifier, pageNumber);
		parts.push(`## Page ${pageNumber}`, "", page?.text ?? "", "");
	}

	await ensureDirectory(pageOcrDirectory(state.identifier, document.identifier));
	await writeFile(fullOcrPath(state.identifier, document.identifier), parts.join("\n").trimEnd() + "\n", "utf8");
};

const ocrBatchPageKey = (documentIdentifier: string, pageNumber: number): string => {
	return `${documentIdentifier}__page-${String(pageNumber).padStart(4, "0")}`;
};

const delay = async (milliseconds: number, signal?: AbortSignal): Promise<void> => {
	await new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("OCR batch cancelled."));
			return;
		}

		let timeout: ReturnType<typeof setTimeout>;

		const onAbort = (): void => {
			clearTimeout(timeout);
			reject(new Error("OCR batch cancelled."));
		};

		timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, milliseconds);

		signal?.addEventListener("abort", onAbort, { once: true });
	});
};

const saveOcrPageResult = async (
	packageIdentifier: string,
	document: DocumentState,
	pageNumber: number,
	result: {
		text: string;
		images: Awaited<ReturnType<typeof runOcrPage>>["images"];
		usage: UsageState;
		model: string;
		engine?: OcrPageResult["engine"];
	}
): Promise<OcrImage[]> => {
	const images = await saveImages(packageIdentifier, document.identifier, pageNumber, result.images);

	const pageResult: OcrPageResult = {
		documentIdentifier: document.identifier,
		pageNumber,
		text: result.text,
		images,
		usage: result.usage,
		model: result.model,
		engine: result.engine,
		createdAt: new Date().toISOString()
	};

	await writeJson(pageOcrJsonPath(packageIdentifier, document.identifier, pageNumber), pageResult);
	await writeFile(pageOcrMarkdownPath(packageIdentifier, document.identifier, pageNumber), `${result.text}\n`, "utf8");

	return images;
};

const recordOcrBatchCost = (state: PackageState, batch: BatchObject): void => {
	if (batch.status !== "completed" || state.ocrBatchCostRecorded === true) return;

	const batchCost = batch.usage?.cost ?? 0;
	const requestsByDocument = new Map<string, number>();

	for (const description of Object.values(state.ocrBatchRequestMap ?? {})) {
		requestsByDocument.set(
			description.documentIdentifier,
			(requestsByDocument.get(description.documentIdentifier) ?? 0) + 1
		);
	}

	const totalRequests = [...requestsByDocument.values()].reduce((total, count) => total + count, 0);

	state.costUsd += batchCost;
	state.ocrBatchCostRecorded = true;

	if (totalRequests === 0) return;

	for (const document of state.documents) {
		const count = requestsByDocument.get(document.identifier) ?? 0;
		if (count > 0) document.costUsd += batchCost * (count / totalRequests);
	}
};

const waitForOcrBatch = async (
	packageIdentifier: string,
	batchIdentifier: string,
	signal?: AbortSignal
): Promise<void> => {
	const settings = await readSettings();
	const client = getOpenRouterClient();
	const terminalStatuses = new Set(["completed", "failed", "expired", "cancelled"]);
	const lookupGraceMilliseconds = 5 * 60 * 1000;
	let lookupMissingSince: number | undefined;

	while (true) {
		if (signal?.aborted) throw new Error("OCR batch cancelled.");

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
					currentState.ocrBatchStatus = "failed";
				});

				throw error;
			}

			await updatePackageState(packageIdentifier, (currentState) => {
				currentState.ocrBatchStatus = "validating";
				currentState.currentStep = "Waiting for the OCR batch to become available";
			});

			await delay(Math.max(5, settings.batchPollIntervalSeconds) * 1000, signal);
			continue;
		}

		await updatePackageState(packageIdentifier, (currentState) => {
			currentState.status = "ocr";
			currentState.error = undefined;
			currentState.ocrBatchStatus = batch.status;
			currentState.currentStep = `OCR batch ${batch.status} (${batch.requestCounts.completed}/${batch.requestCounts.total})`;
			recordOcrBatchCost(currentState, batch);
		});

		if (terminalStatuses.has(batch.status)) {
			if (batch.status !== "completed") {
				throw new Error(`OCR batch ${batch.status}: ${batch.error?.message ?? "unknown error"}`);
			}

			return;
		}

		await delay(Math.max(5, settings.batchPollIntervalSeconds) * 1000, signal);
	}
};

const readOcrBatchResults = async (batchIdentifier: string): Promise<Map<string, { text: string; usage: UsageState }>> => {
	const client = getOpenRouterClient();
	const payloads = new Map<string, { text: string; usage: UsageState }>();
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
				logger.warn(`OCR batch row ${row.customId} failed: ${row.error.message}`);
				continue;
			}

			const parsed = parseNativeOcrChatBody(row.response?.body);

			if (parsed.text.trim().length === 0) {
				logger.warn(`OCR batch row ${row.customId} returned no text.`);
				continue;
			}

			payloads.set(row.customId, parsed);
		}

		if (!page.result.hasMore || !page.result.nextCursor) break;

		previousCursor = cursor;
		cursor = page.result.nextCursor;

		if (cursor === previousCursor) break;
	}

	return payloads;
};

const runBatchOcrForPackage = async (
	packageIdentifier: string,
	settings: Settings,
	pageTasks: Array<{ document: DocumentState; pageNumber: number }>,
	options: OcrOptions
): Promise<void> => {
	let state = await readPackageState(packageIdentifier);
	const pendingPages: Array<{ document: DocumentState; pageNumber: number }> = [];

	for (const task of pageTasks) {
		if (options.force === true) {
			pendingPages.push(task);
			continue;
		}

		const existingPage = await readOcrPage(packageIdentifier, task.document.identifier, task.pageNumber);
		if (!existingPage) pendingPages.push(task);
	}

	if (pendingPages.length === 0) return;

	const requestMap = state.ocrBatchRequestMap ?? {};
	const pendingKeys = pendingPages.map((task) => ocrBatchPageKey(task.document.identifier, task.pageNumber));
	const batchCoversPages = pendingKeys.every((key) => requestMap[key] !== undefined);
	const failedStatuses = new Set(["failed", "expired", "cancelled"]);
	const mustResubmit = state.ocrBatchIdentifier === undefined
		|| !batchCoversPages
		|| (state.ocrBatchStatus !== undefined && failedStatuses.has(state.ocrBatchStatus));

	if (mustResubmit) {
		const requests: Array<{ customId: string; body: Record<string, unknown> }> = [];
		const newRequestMap: Record<string, OcrBatchRequestDescription> = {};

		for (const { document, pageNumber } of pendingPages) {
			const customId = ocrBatchPageKey(document.identifier, pageNumber);
			const pageBytes = await readPagePdf(pagePdfDirectory(packageIdentifier, document.identifier), pageNumber);

			requests.push({
				customId,
				body: buildNativeOcrBatchBody(
					settings.ocrModel,
					pageBytes,
					`${sanitizeFilename(document.filename).replace(/\.pdf$/i, "")}-page-${String(pageNumber).padStart(3, "0")}.pdf`
				)
			});

			newRequestMap[customId] = {
				documentIdentifier: document.identifier,
				pageNumber
			};
		}

		const client = getOpenRouterClient();
		const batch = await client.batch.createBatches({
			batchSubmitBody: {
				endpoint: "/v1/chat/completions",
				model: settings.ocrModel,
				completionWindow: "24h",
				requests
			}
		});

		await updatePackageState(packageIdentifier, (currentState) => {
			currentState.ocrBatchIdentifier = batch.id;
			currentState.ocrBatchStatus = batch.status;
			currentState.ocrBatchRequestMap = newRequestMap;
			currentState.ocrBatchCostRecorded = false;
			currentState.currentStep = `OCR batch submitted (${requests.length} pages)`;
		});

		await appendPackageLog(packageIdentifier, {
			event: "ocr_batch_submitted",
			batchIdentifier: batch.id,
			requestCount: requests.length
		});

		logger.info(`OCR batch ${batch.id} submitted for ${packageIdentifier} (${requests.length} pages).`);
	}

	state = await readPackageState(packageIdentifier);

	if (!state.ocrBatchIdentifier) throw new Error("No OCR batch identifier is stored for this package.");

	const ocrBatchIdentifier = state.ocrBatchIdentifier;

	await waitForOcrBatch(packageIdentifier, ocrBatchIdentifier, options.signal);

	state = await readPackageState(packageIdentifier);

	const payloads = await readOcrBatchResults(ocrBatchIdentifier);
	const savedKeys = new Set<string>();
	const remainingPages: Array<{ document: DocumentState; pageNumber: number }> = [];

	for (const { document, pageNumber } of pendingPages) {
		const customId = ocrBatchPageKey(document.identifier, pageNumber);
		const payload = payloads.get(customId);

		if (!payload) {
			remainingPages.push({ document, pageNumber });
			continue;
		}

		const images = await saveOcrPageResult(packageIdentifier, document, pageNumber, {
			text: payload.text,
			images: [],
			usage: payload.usage,
			model: settings.ocrModel,
			engine: "native"
		});

		savedKeys.add(customId);

		await appendPackageLog(packageIdentifier, {
			event: "ocr_page_completed",
			documentIdentifier: document.identifier,
			pageNumber,
			characterCount: payload.text.length,
			imageCount: images.length,
			engine: "native",
			usage: payload.usage
		});
	}

	if (remainingPages.length > 0) {
		await appendPackageLog(packageIdentifier, {
			event: "ocr_batch_fallback",
			pageCount: remainingPages.length
		});

		logger.warn(`OCR batch: falling back to Mistral OCR for ${remainingPages.length} page(s).`);

		await runWithConcurrency(remainingPages, settings.ocrConcurrency, async (task) => {
			if (options.signal?.aborted) throw new Error("OCR cancelled.");

			const pageBytes = await readPagePdf(pagePdfDirectory(packageIdentifier, task.document.identifier), task.pageNumber);

			const result = await runOcrPage({
				model: settings.ocrModel,
				engine: "mistral-ocr",
				pdfBytes: pageBytes,
				filename: `${sanitizeFilename(task.document.filename).replace(/\.pdf$/i, "")}-page-${String(task.pageNumber).padStart(3, "0")}.pdf`,
				signal: options.signal
			});

			const images = await saveOcrPageResult(packageIdentifier, task.document, task.pageNumber, result);

			task.document.costUsd += result.usage.costUsd;
			state.costUsd += result.usage.costUsd;

			await appendPackageLog(packageIdentifier, {
				event: "ocr_page_completed",
				documentIdentifier: task.document.identifier,
				pageNumber: task.pageNumber,
				characterCount: result.text.length,
				imageCount: images.length,
				engine: result.engine,
				usage: result.usage
			});
		});
	}

	for (const document of state.documents) {
		document.ocrPagesCompleted = document.pageCount;
		document.ocrStatus = "completed";
	}

	await writePackageState(state);

	await appendPackageLog(packageIdentifier, {
		event: "ocr_batch_completed",
		batchIdentifier: ocrBatchIdentifier,
		pageCount: savedKeys.size,
		fallbackPageCount: remainingPages.length,
		costUsd: state.costUsd
	});
};

export const runOcrForPackage = async (packageIdentifier: string, options: OcrOptions = {}): Promise<void> => {
	let state = await readPackageState(packageIdentifier);
	const settings = await readSettings();
	const concurrency = state.mode === "sequential" ? 1 : settings.ocrConcurrency;
	const useBatchOcr = state.mode === "batch" && settings.ocrEngine === "native";

	state.status = "ocr";
	state.error = undefined;
	state.currentStep = "Preparing pages";
	await writePackageState(state);

	let persistChain = Promise.resolve();

	const persist = async (): Promise<void> => {
		persistChain = persistChain.then(() => writePackageState(state));
		await persistChain;
	};

	const pageTasks: Array<{ document: DocumentState; pageNumber: number }> = [];

	for (const document of state.documents) {
		document.ocrStatus = "running";
		document.ocrPagesCompleted = 0;
		document.error = undefined;

		const originalPath = path.join(packageDirectory(packageIdentifier), "originals", document.storedFilename);
		const originalBytes = new Uint8Array(await readFile(originalPath));
		const pageDirectory = pagePdfDirectory(packageIdentifier, document.identifier);

		document.pageCount = await splitPdfIntoPages(originalBytes, pageDirectory);
		await ensureDirectory(pageOcrDirectory(packageIdentifier, document.identifier));
		await ensureDirectory(documentDirectory(packageIdentifier, document.identifier));

		for (let pageNumber = 1; pageNumber <= document.pageCount; pageNumber++) {
			pageTasks.push({ document, pageNumber });
		}

		await persist();
	}

	const totalPages = pageTasks.length;
	let completedPages = 0;

	state.currentStep = useBatchOcr ? "Submitting OCR batch" : `OCRing pages (${concurrency} in parallel)`;
	await persist();

	await appendPackageLog(packageIdentifier, {
		event: "ocr_started",
		totalPages,
		concurrency,
		engine: settings.ocrEngine,
		batch: useBatchOcr
	});

	try {
		if (useBatchOcr) {
			await runBatchOcrForPackage(packageIdentifier, settings, pageTasks, options);
			state = await readPackageState(packageIdentifier);
			completedPages = totalPages;
		} else {
			await runWithConcurrency(pageTasks, concurrency, async (task) => {
			if (options.signal?.aborted) throw new Error("OCR cancelled.");

			const { document, pageNumber } = task;
			const existingPage = options.force ? undefined : await readOcrPage(packageIdentifier, document.identifier, pageNumber);

			if (!existingPage) {
				const pageBytes = await readPagePdf(pagePdfDirectory(packageIdentifier, document.identifier), pageNumber);

				const result = await runOcrPage({
					model: settings.ocrModel,
					engine: settings.ocrEngine,
					pdfBytes: pageBytes,
					filename: `${sanitizeFilename(document.filename).replace(/\.pdf$/i, "")}-page-${String(pageNumber).padStart(3, "0")}.pdf`,
					signal: options.signal
				});

				const images = await saveImages(packageIdentifier, document.identifier, pageNumber, result.images);

				const pageResult: OcrPageResult = {
					documentIdentifier: document.identifier,
					pageNumber,
					text: result.text,
					images,
					usage: result.usage,
					model: result.model,
					engine: result.engine,
					createdAt: new Date().toISOString()
				};

				await writeJson(pageOcrJsonPath(packageIdentifier, document.identifier, pageNumber), pageResult);
				await writeFile(pageOcrMarkdownPath(packageIdentifier, document.identifier, pageNumber), `${result.text}\n`, "utf8");

				document.costUsd += result.usage.costUsd;
				state.costUsd += result.usage.costUsd;

				await appendPackageLog(packageIdentifier, {
					event: "ocr_page_completed",
					documentIdentifier: document.identifier,
					pageNumber,
					characterCount: result.text.length,
					imageCount: images.length,
					engine: result.engine,
					usage: result.usage
				});
			}

			document.ocrPagesCompleted += 1;
			completedPages += 1;

			options.onProgress?.({
				completedPages,
				totalPages,
				documentIdentifier: document.identifier,
				pageNumber
			});

			await persist();
		});
	}

		for (const document of state.documents) {
			await writeFullMarkdown(state, document);
			document.ocrStatus = "completed";
		}

		state.currentStep = "OCR completed";
		await persist();

		await appendPackageLog(packageIdentifier, {
			event: "ocr_completed",
			totalPages,
			costUsd: state.costUsd
		});

		logger.info(`OCR completed for ${state.name} (${totalPages} pages, $${state.costUsd.toFixed(4)}).`);
	} catch (error) {
		if (useBatchOcr) {
			state = await readPackageState(packageIdentifier);
		}

		for (const document of state.documents) {
			if (document.ocrStatus === "running") document.ocrStatus = "failed";
		}

		state.status = "failed";
		state.error = error instanceof Error ? error.message : String(error);
		state.currentStep = "OCR failed";
		await persist();

		await appendPackageLog(packageIdentifier, {
			event: "ocr_failed",
			error: state.error
		});

		throw error;
	}
};
