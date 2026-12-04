import { randomUUID } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import { config } from "../config.ts";
import { createPackageArchive } from "./archive.ts";
import { logger } from "./logger.ts";
import { readOcrPage } from "./ocr.ts";
import { readPdfPageCount } from "./pdf.ts";
import { cancelPackage, isPackageActive, pausePackage, resumePackage, startPackage } from "./pipeline.ts";
import { answerQuestion } from "./questions.ts";
import {
	appendPackageLog,
	defaultSettings,
	ensureDirectory,
	listPackageStates,
	outputDirectory,
	packageDirectory,
	pageAssetDirectory,
	readPackageLog,
	readPackageState,
	readPrompts,
	readQuestions,
	readJson,
	readSettings,
	sanitizeFilename,
	writePackageState,
	writePrompts,
	writeSettings
} from "./storage.ts";
import { readVerificationResult } from "./verification.ts";
import type {
	PackageState,
	ProcessingMode,
	PromptDefinition,
	Settings
} from "./types.ts";

class HttpError extends Error {
	statusCode: number;

	constructor(statusCode: number, message: string) {
		super(message);
		this.statusCode = statusCode;
	}
};

const sendJson = (response: ServerResponse, statusCode: number, value: unknown): void => {
	const body = Buffer.from(JSON.stringify(value, null, "\t"), "utf8");

	response.writeHead(statusCode, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": body.length,
		"Cache-Control": "no-store"
	});
	response.end(body);
};

const sendText = (response: ServerResponse, statusCode: number, value: string, contentType = "text/plain; charset=utf-8"): void => {
	const body = Buffer.from(value, "utf8");

	response.writeHead(statusCode, {
		"Content-Type": contentType,
		"Content-Length": body.length,
		"Cache-Control": "no-store"
	});
	response.end(body);
};

const sendBuffer = (response: ServerResponse, statusCode: number, body: Uint8Array, contentType: string, filename?: string): void => {
	const headers: Record<string, string | number> = {
		"Content-Type": contentType,
		"Content-Length": body.length,
		"Cache-Control": "no-store"
	};

	if (filename) headers["Content-Disposition"] = `attachment; filename="${filename}"`;

	response.writeHead(statusCode, headers);
	response.end(Buffer.from(body));
};

const readBody = async (request: IncomingMessage, maximumBytes: number): Promise<Buffer> => {
	const chunks: Buffer[] = [];
	let totalBytes = 0;

	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buffer.length;

		if (totalBytes > maximumBytes) throw new HttpError(413, "Request body is too large.");

		chunks.push(buffer);
	}

	return Buffer.concat(chunks);
};

const readJsonBody = async <Value>(request: IncomingMessage, maximumBytes = config.maximumBodyBytes): Promise<Value> => {
	const body = await readBody(request, maximumBytes);

	try {
		return JSON.parse(body.toString("utf8")) as Value;
	} catch {
		throw new HttpError(400, "Invalid JSON body.");
	}
};

const assertIdentifier = (value: string, label: string): string => {
	if (!/^[a-zA-Z0-9-]{8,64}$/.test(value)) throw new HttpError(400, `Invalid ${label}.`);
	return value;
};

const assertFilename = (value: string, label: string): string => {
	if (value === "." || value === ".." || !/^[a-zA-Z0-9._-]{1,200}$/.test(value)) {
		throw new HttpError(400, `Invalid ${label}.`);
	}

	return value;
};

const loadPackage = async (packageIdentifier: string): Promise<PackageState> => {
	try {
		return await readPackageState(assertIdentifier(packageIdentifier, "package identifier"));
	} catch (error) {
		if (error instanceof HttpError) throw error;
		throw new HttpError(404, "Package not found.");
	}
};

const contentTypeFor = (filename: string): string => {
	const extension = path.extname(filename).toLowerCase();

	if (extension === ".html") return "text/html; charset=utf-8";
	if (extension === ".js") return "text/javascript; charset=utf-8";
	if (extension === ".css") return "text/css; charset=utf-8";
	if (extension === ".json") return "application/json; charset=utf-8";
	if (extension === ".md") return "text/markdown; charset=utf-8";
	if (extension === ".pdf") return "application/pdf";
	if (extension === ".png") return "image/png";
	if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
	if (extension === ".webp") return "image/webp";
	if (extension === ".gif") return "image/gif";

	return "application/octet-stream";
};

const resolveWithin = (directory: string, relativePath: string): string => {
	const resolvedDirectory = path.resolve(directory);
	const resolvedPath = path.resolve(directory, relativePath);

	if (resolvedPath !== resolvedDirectory && !resolvedPath.startsWith(`${resolvedDirectory}${path.sep}`)) {
		throw new HttpError(400, "Invalid path.");
	}

	return resolvedPath;
};

const serveStatic = async (pathname: string, response: ServerResponse): Promise<boolean> => {
	const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");

	let filePath: string;

	try {
		filePath = resolveWithin(config.webDirectory, relativePath);
	} catch {
		return false;
	}

	try {
		const body = await readFile(filePath);
		response.writeHead(200, {
			"Content-Type": contentTypeFor(filePath),
			"Content-Length": body.length,
			"Cache-Control": "no-store"
		});
		response.end(body);
		return true;
	} catch {
		return false;
	}
};

const listOutputFiles = async (packageIdentifier: string): Promise<string[]> => {
	try {
		const entries = await readdir(outputDirectory(packageIdentifier), { withFileTypes: true });
		return entries
			.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
};

const getDocument = (state: PackageState, documentIdentifier: string) => {
	const document = state.documents.find((candidate) => candidate.identifier === documentIdentifier);

	if (!document) throw new HttpError(404, "Document not found.");

	return document;
};

const handleApiRequest = async (
	request: IncomingMessage,
	response: ServerResponse,
	segments: string[],
	url: URL
): Promise<void> => {
	const method = request.method ?? "GET";

	if (segments[1] === "health" && method === "GET") {
		sendJson(response, 200, {
			ok: true,
			hasApiKey: config.openRouterApiKey.length > 0,
			port: config.port
		});
		return;
	}

	if (segments[1] === "packages") {
		if (segments.length === 2) {
			if (method === "GET") {
				const states = await listPackageStates();
				sendJson(response, 200, states.map((state) => ({
					...state,
					active: isPackageActive(state.identifier)
				})));
				return;
			}

			if (method === "POST") {
				const body = await readJsonBody<{
					name?: string;
					mode?: ProcessingMode;
					promptIdentifier?: string;
					enableLlmAudit?: boolean;
				}>(request);

				const name = (body.name ?? "").trim();
				const mode = body.mode ?? "sequential";
				const promptIdentifier = body.promptIdentifier ?? "default-writing";

				if (name.length === 0) throw new HttpError(400, "Package name is required.");
				if (!["sequential", "parallel", "batch"].includes(mode)) throw new HttpError(400, "Invalid processing mode.");

				const prompts = await readPrompts();
				const prompt = prompts.find((candidate) => candidate.identifier === promptIdentifier && candidate.phase === "writing");

				if (!prompt) throw new HttpError(400, "Writing prompt not found.");

				const now = new Date().toISOString();
				const state: PackageState = {
					identifier: randomUUID(),
					name,
					status: "created",
					mode,
					promptIdentifier,
					enableLlmAudit: body.enableLlmAudit === true,
					createdAt: now,
					updatedAt: now,
					documents: [],
					costUsd: 0,
					currentStep: "Waiting for PDFs"
				};

				await ensureDirectory(packageDirectory(state.identifier));
				await writePackageState(state);

				sendJson(response, 201, state);
				return;
			}
		}

		const packageIdentifier = segments[2];

		if (packageIdentifier && segments.length === 3) {
			const state = await loadPackage(packageIdentifier);

			if (method === "GET") {
				const questions = await readQuestions(packageIdentifier);
				const prompts = await readPrompts();
				const settings = await readSettings();
				const prompt = prompts.find((candidate) => candidate.identifier === state.promptIdentifier);
				const documents = [];

				for (const document of state.documents) {
					const verification = await readVerificationResult(packageIdentifier, document.identifier);
					const flagsByPage = new Map((verification?.pages ?? []).map((page) => [page.pageNumber, page.flags]));
					const pages = [];

					for (let pageNumber = 1; pageNumber <= document.pageCount; pageNumber++) {
						const page = await readOcrPage(packageIdentifier, document.identifier, pageNumber);

						pages.push({
							pageNumber,
							characterCount: page?.text.length ?? 0,
							imageCount: page?.images.length ?? 0,
							engine: page?.engine,
							flags: flagsByPage.get(pageNumber) ?? []
						});
					}

					documents.push({
						...document,
						pages
					});
				}

				sendJson(response, 200, {
					package: {
						...state,
						active: isPackageActive(packageIdentifier)
					},
					questions,
					prompt,
					prompts,
					settings,
					documents,
					outputs: await listOutputFiles(packageIdentifier)
				});
				return;
			}

			if (method === "DELETE") {
				if (isPackageActive(packageIdentifier)) throw new HttpError(409, "Pause or cancel the package before deleting it.");
				await rm(packageDirectory(packageIdentifier), { recursive: true, force: true });
				sendJson(response, 200, { deleted: true });
				return;
			}
		}

		if (packageIdentifier && segments[3] === "documents" && segments.length === 4 && method === "POST") {
			const state = await loadPackage(packageIdentifier);

			if (isPackageActive(packageIdentifier)) throw new HttpError(409, "Pause the package before adding documents.");
			if (state.status === "completed") throw new HttpError(409, "This package is already completed.");

			const filenameHeader = request.headers["x-filename"];
			const rawFilename = Array.isArray(filenameHeader) ? filenameHeader[0] : filenameHeader;
			let filename = "document.pdf";

			if (rawFilename) {
				try {
					filename = decodeURIComponent(rawFilename);
				} catch {
					filename = rawFilename;
				}
			}

			filename = path.basename(filename).slice(0, 200);
			if (filename.length === 0) filename = "document.pdf";

			const body = await readBody(request, config.maximumUploadBytes);

			if (body.length === 0 || body.subarray(0, 5).toString("utf8") !== "%PDF-") {
				throw new HttpError(400, "The uploaded file is not a valid PDF.");
			}

			const documentIdentifier = randomUUID();
			const storedFilename = `${documentIdentifier}.pdf`;
			const originalsDirectory = path.join(packageDirectory(packageIdentifier), "originals");
			await ensureDirectory(originalsDirectory);
			await writeFile(path.join(originalsDirectory, storedFilename), body);

			let pageCount: number;

			try {
				pageCount = await readPdfPageCount(new Uint8Array(body));
			} catch {
				await rm(path.join(originalsDirectory, storedFilename), { force: true });
				throw new HttpError(400, "Could not read the PDF. Is it encrypted or corrupt?");
			}

			state.documents.push({
				identifier: documentIdentifier,
				filename,
				storedFilename,
				pageCount,
				ocrStatus: "pending",
				verificationStatus: "pending",
				writingStatus: "pending",
				ocrPagesCompleted: 0,
				costUsd: 0
			});
			state.currentStep = "Waiting to start";

			await writePackageState(state);
			await appendPackageLog(packageIdentifier, {
				event: "document_added",
				documentIdentifier,
				filename,
				pageCount
			});

			sendJson(response, 201, {
				documentIdentifier,
				filename,
				pageCount
			});
			return;
		}

		if (packageIdentifier && segments[3] === "documents" && segments[4] && segments.length === 5 && method === "DELETE") {
			const state = await loadPackage(packageIdentifier);

			if (isPackageActive(packageIdentifier)) throw new HttpError(409, "Pause the package before removing documents.");

			const documentIdentifier = assertIdentifier(segments[4], "document identifier");
			const document = getDocument(state, documentIdentifier);

			state.documents = state.documents.filter((candidate) => candidate.identifier !== documentIdentifier);
			await writePackageState(state);

			await rm(path.join(packageDirectory(packageIdentifier), "documents", documentIdentifier), { recursive: true, force: true });
			await rm(path.join(packageDirectory(packageIdentifier), "verification", `${documentIdentifier}.json`), { force: true });

			const sessionPath = path.join(packageDirectory(packageIdentifier), "sessions", `${documentIdentifier}.json`);
			const session = await readJson<{ writtenDocuments?: string[] } | null>(sessionPath, null);

			for (const writtenDocument of session?.writtenDocuments ?? []) {
				await rm(path.join(outputDirectory(packageIdentifier), writtenDocument), { force: true });
			}

			const batchOutputFilename = `${sanitizeFilename(document.filename.replace(/\.pdf$/i, ""))}.md`;
			await rm(path.join(outputDirectory(packageIdentifier), batchOutputFilename), { force: true });
			await rm(sessionPath, { force: true });
			await rm(path.join(packageDirectory(packageIdentifier), "originals", document.storedFilename), { force: true });

			sendJson(response, 200, { deleted: true });
			return;
		}

		if (packageIdentifier && segments.length === 4 && method === "POST") {
			await loadPackage(packageIdentifier);

			if (segments[3] === "start") {
				await startPackage(packageIdentifier);
				sendJson(response, 202, { started: true });
				return;
			}

			if (segments[3] === "pause") {
				await pausePackage(packageIdentifier);
				sendJson(response, 202, { paused: true });
				return;
			}

			if (segments[3] === "resume") {
				await resumePackage(packageIdentifier);
				sendJson(response, 202, { resumed: true });
				return;
			}

			if (segments[3] === "cancel") {
				await cancelPackage(packageIdentifier);
				sendJson(response, 202, { cancelled: true });
				return;
			}
		}

		if (packageIdentifier && segments[3] === "questions" && segments.length === 4 && method === "GET") {
			await loadPackage(packageIdentifier);
			sendJson(response, 200, await readQuestions(packageIdentifier));
			return;
		}

		if (packageIdentifier && segments[3] === "questions" && segments[4] && segments[5] === "answer" && method === "POST") {
			await loadPackage(packageIdentifier);

			const body = await readJsonBody<{
				answer?: string;
				dismissed?: boolean;
			}>(request);

			const questionIdentifier = assertIdentifier(segments[4], "question identifier");
			const answer = typeof body.answer === "string" ? body.answer : "";
			const dismissed = body.dismissed === true;

			if (!dismissed && answer.trim().length === 0) throw new HttpError(400, "An answer is required.");

			await answerQuestion(packageIdentifier, questionIdentifier, answer, dismissed);
			sendJson(response, 200, await readQuestions(packageIdentifier));
			return;
		}

		if (packageIdentifier && segments[3] === "documents" && segments[4] && segments[5] === "pages" && segments[6]) {
			const state = await loadPackage(packageIdentifier);
			const documentIdentifier = assertIdentifier(segments[4], "document identifier");
			const document = getDocument(state, documentIdentifier);
			const pageNumber = Number(segments[6]);

			if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > document.pageCount) {
				throw new HttpError(404, "Page not found.");
			}

			if (segments.length === 7 && method === "GET") {
				const page = await readOcrPage(packageIdentifier, documentIdentifier, pageNumber);
				const verification = await readVerificationResult(packageIdentifier, documentIdentifier);
				const flags = verification?.pages.find((candidate) => candidate.pageNumber === pageNumber)?.flags ?? [];

				if (!page) {
					sendJson(response, 200, {
						pageNumber,
						text: "",
						images: [],
						flags: [...flags, "missing"]
					});
					return;
				}

				sendJson(response, 200, {
					pageNumber,
					text: page.text,
					images: page.images.map((image) => ({
						url: image.url ?? `/api/packages/${packageIdentifier}/documents/${documentIdentifier}/pages/${pageNumber}/images/${encodeURIComponent(image.filename)}`,
						mediaType: image.mediaType
					})),
					flags
				});
				return;
			}

			if (segments.length === 9 && segments[7] === "images" && method === "GET") {
				const filename = assertFilename(segments[8] ?? "", "image filename");
				const imagePath = resolveWithin(pageAssetDirectory(packageIdentifier, documentIdentifier), filename);

				try {
					const body = await readFile(imagePath);
					sendBuffer(response, 200, body, contentTypeFor(filename));
				} catch {
					throw new HttpError(404, "Image not found.");
				}
				return;
			}
		}

		if (packageIdentifier && segments[3] === "output" && method === "GET") {
			await loadPackage(packageIdentifier);

			if (segments.length === 4) {
				sendJson(response, 200, { files: await listOutputFiles(packageIdentifier) });
				return;
			}

			if (segments.length === 5) {
				const filename = assertFilename(segments[4] ?? "", "output filename");
				const filePath = resolveWithin(outputDirectory(packageIdentifier), filename);

				try {
					sendText(response, 200, await readFile(filePath, "utf8"), "text/markdown; charset=utf-8");
				} catch {
					throw new HttpError(404, "Output file not found.");
				}
				return;
			}
		}

		if (packageIdentifier && segments[3] === "logs" && segments.length === 4 && method === "GET") {
			await loadPackage(packageIdentifier);
			sendText(response, 200, await readPackageLog(packageIdentifier, 800));
			return;
		}

		if (packageIdentifier && segments[3] === "export.zip" && segments.length === 4 && method === "GET") {
			const state = await loadPackage(packageIdentifier);
			const archive = await createPackageArchive(packageIdentifier);
			const filename = `${sanitizeFilename(state.name)}.zip`;
			sendBuffer(response, 200, archive, "application/zip", filename);
			return;
		}
	}

	if (segments[1] === "prompts") {
		if (segments.length === 2) {
			if (method === "GET") {
				sendJson(response, 200, await readPrompts());
				return;
			}

			if (method === "POST") {
				const body = await readJsonBody<{
					name?: string;
					phase?: PromptDefinition["phase"];
					content?: string;
					isDefault?: boolean;
				}>(request);

				const name = (body.name ?? "").trim();
				const phase = body.phase ?? "writing";
				const content = (body.content ?? "").trim();

				if (name.length === 0) throw new HttpError(400, "Prompt name is required.");
				if (!["writing", "verification"].includes(phase)) throw new HttpError(400, "Invalid prompt phase.");
				if (content.length === 0) throw new HttpError(400, "Prompt content is required.");

				const prompts = await readPrompts();

				if (body.isDefault === true) {
					for (const prompt of prompts) {
						if (prompt.phase === phase) prompt.isDefault = false;
					}
				}

				const prompt: PromptDefinition = {
					identifier: randomUUID(),
					name,
					phase,
					content,
					isDefault: body.isDefault === true
				};

				prompts.push(prompt);
				await writePrompts(prompts);
				sendJson(response, 201, prompt);
				return;
			}
		}

		const promptIdentifier = segments[2];

		if (promptIdentifier && segments.length === 3) {
			const prompts = await readPrompts();
			const prompt = prompts.find((candidate) => candidate.identifier === promptIdentifier);

			if (!prompt) throw new HttpError(404, "Prompt not found.");

			if (method === "PUT") {
				const body = await readJsonBody<{
					name?: string;
					phase?: PromptDefinition["phase"];
					content?: string;
					isDefault?: boolean;
				}>(request);

				if (body.name !== undefined) {
					const name = body.name.trim();
					if (name.length === 0) throw new HttpError(400, "Prompt name is required.");
					prompt.name = name;
				}

				if (body.phase !== undefined) {
					if (!["writing", "verification"].includes(body.phase)) throw new HttpError(400, "Invalid prompt phase.");
					prompt.phase = body.phase;
				}

				if (body.content !== undefined) {
					const content = body.content.trim();
					if (content.length === 0) throw new HttpError(400, "Prompt content is required.");
					prompt.content = content;
				}

				if (body.isDefault !== undefined) {
					prompt.isDefault = body.isDefault;

					if (body.isDefault) {
						for (const candidate of prompts) {
							if (candidate.identifier !== prompt.identifier && candidate.phase === prompt.phase) candidate.isDefault = false;
						}
					}
				}

				await writePrompts(prompts);
				sendJson(response, 200, prompt);
				return;
			}

			if (method === "DELETE") {
				const states = await listPackageStates();

				if (states.some((state) => state.promptIdentifier === promptIdentifier)) {
					throw new HttpError(409, "This prompt is used by a package.");
				}

				const remainingPrompts = prompts.filter((candidate) => candidate.identifier !== promptIdentifier);
				const samePhasePrompts = remainingPrompts.filter((candidate) => candidate.phase === prompt.phase);

				if (samePhasePrompts.length === 0) throw new HttpError(409, "At least one prompt is required for this phase.");

				if (prompt.isDefault && samePhasePrompts.every((candidate) => !candidate.isDefault)) {
					const replacement = samePhasePrompts[0];
					if (replacement) replacement.isDefault = true;
				}

				await writePrompts(remainingPrompts);
				sendJson(response, 200, { deleted: true });
				return;
			}
		}
	}

	if (segments[1] === "settings") {
		if (method === "GET") {
			sendJson(response, 200, {
				settings: await readSettings(),
				defaults: defaultSettings(),
				hasApiKey: config.openRouterApiKey.length > 0,
				storageDirectory: config.storageDirectory,
				port: config.port
			});
			return;
		}

		if (method === "PUT") {
			const body = await readJsonBody<Partial<Settings>>(request);
			const settings = await readSettings();

			if (body.ocrModel !== undefined) {
				if (body.ocrModel.trim().length === 0) throw new HttpError(400, "OCR model is required.");
				settings.ocrModel = body.ocrModel.trim();
			}

			if (body.ocrEngine !== undefined) {
				if (body.ocrEngine !== "native" && body.ocrEngine !== "mistral-ocr") {
					throw new HttpError(400, "OCR engine must be native or mistral-ocr.");
				}

				settings.ocrEngine = body.ocrEngine;
			}

			if (body.writingModel !== undefined) {
				if (body.writingModel.trim().length === 0) throw new HttpError(400, "Writing model is required.");
				settings.writingModel = body.writingModel.trim();
			}

			if (body.verificationModel !== undefined) {
				if (body.verificationModel.trim().length === 0) throw new HttpError(400, "Verification model is required.");
				settings.verificationModel = body.verificationModel.trim();
			}

			if (body.ocrConcurrency !== undefined) {
				if (!Number.isInteger(body.ocrConcurrency) || body.ocrConcurrency < 1 || body.ocrConcurrency > 16) {
					throw new HttpError(400, "OCR concurrency must be between 1 and 16.");
				}
				settings.ocrConcurrency = body.ocrConcurrency;
			}

			if (body.writingConcurrency !== undefined) {
				if (!Number.isInteger(body.writingConcurrency) || body.writingConcurrency < 1 || body.writingConcurrency > 16) {
					throw new HttpError(400, "Writing concurrency must be between 1 and 16.");
				}
				settings.writingConcurrency = body.writingConcurrency;
			}

			if (body.batchPollIntervalSeconds !== undefined) {
				if (!Number.isInteger(body.batchPollIntervalSeconds) || body.batchPollIntervalSeconds < 5 || body.batchPollIntervalSeconds > 3600) {
					throw new HttpError(400, "Batch poll interval must be between 5 and 3600 seconds.");
				}
				settings.batchPollIntervalSeconds = body.batchPollIntervalSeconds;
			}

			await writeSettings(settings);
			sendJson(response, 200, settings);
			return;
		}
	}

	throw new HttpError(404, "API route not found.");
};

const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
	const method = request.method ?? "GET";
	const requestUrl = request.url ?? "/";
	const url = new URL(requestUrl, `http://${request.headers.host ?? "localhost"}`);
	let pathname: string;

	try {
		pathname = decodeURIComponent(url.pathname);
	} catch {
		throw new HttpError(400, "Invalid URL.");
	}

	const segments = pathname.split("/").filter((segment) => segment.length > 0);

	if (segments[0] === "api") {
		await handleApiRequest(request, response, segments, url);
		return;
	}

	if (method === "GET" && await serveStatic(pathname, response)) return;

	throw new HttpError(404, "Not found.");
};

export const createHttpServer = () => {
	return createServer((request, response) => {
		void handleRequest(request, response).catch((error: unknown) => {
			if (response.headersSent) {
				response.end();
				return;
			}

			if (error instanceof HttpError) {
				sendJson(response, error.statusCode, { error: error.message });
				return;
			}

			const message = error instanceof Error ? error.message : String(error);
			logger.error("HTTP request failed.", error);
			sendJson(response, 500, { error: message });
		});
	});
};
