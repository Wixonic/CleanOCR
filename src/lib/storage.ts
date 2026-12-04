import { appendFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { config } from "../config.ts";
import type {
	DocumentState,
	PackageState,
	PromptDefinition,
	Question,
	Settings
} from "./types.ts";

export const packagesDirectory = (): string => path.join(config.storageDirectory, "packages");

export const packageDirectory = (packageIdentifier: string): string => path.join(packagesDirectory(), packageIdentifier);

export const documentDirectory = (packageIdentifier: string, documentIdentifier: string): string => path.join(packageDirectory(packageIdentifier), "documents", documentIdentifier);

export const pagePdfDirectory = (packageIdentifier: string, documentIdentifier: string): string => path.join(documentDirectory(packageIdentifier, documentIdentifier), "pages");

export const pageOcrDirectory = (packageIdentifier: string, documentIdentifier: string): string => path.join(documentDirectory(packageIdentifier, documentIdentifier), "ocr");

export const pageAssetDirectory = (packageIdentifier: string, documentIdentifier: string): string => path.join(documentDirectory(packageIdentifier, documentIdentifier), "assets");

export const outputDirectory = (packageIdentifier: string): string => path.join(packageDirectory(packageIdentifier), "output");

export const logDirectory = (packageIdentifier: string): string => path.join(packageDirectory(packageIdentifier), "logs");

export const ensureDirectory = async (directory: string): Promise<void> => {
	await mkdir(directory, { recursive: true });
};

export const writeJson = async (filePath: string, value: unknown): Promise<void> => {
	await ensureDirectory(path.dirname(filePath));
	const temporaryPath = `${filePath}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(value, null, "\t")}\n`, "utf8");
	await rename(temporaryPath, filePath);
};

export const readJson = async <Value>(filePath: string, fallback: Value): Promise<Value> => {
	try {
		return JSON.parse(await readFile(filePath, "utf8")) as Value;
	} catch {
		return fallback;
	}
};

export const readRequiredJson = async <Value>(filePath: string): Promise<Value> => {
	return JSON.parse(await readFile(filePath, "utf8")) as Value;
};

export const packageStatePath = (packageIdentifier: string): string => path.join(packageDirectory(packageIdentifier), "package.json");

export const readPackageState = async (packageIdentifier: string): Promise<PackageState> => {
	return readRequiredJson<PackageState>(packageStatePath(packageIdentifier));
};

export const writePackageState = async (state: PackageState): Promise<void> => {
	state.updatedAt = new Date().toISOString();
	await writeJson(packageStatePath(state.identifier), state);
};

const stateUpdateQueues = new Map<string, Promise<unknown>>();

const enqueueStateUpdate = <Value>(
	packageIdentifier: string,
	task: () => Promise<Value>
): Promise<Value> => {
	const previous = stateUpdateQueues.get(packageIdentifier) ?? Promise.resolve();
	const next = previous.then(task, task);

	stateUpdateQueues.set(packageIdentifier, next.catch(() => undefined));
	return next;
};

export const updatePackageState = async (
	packageIdentifier: string,
	mutator: (state: PackageState) => void
): Promise<PackageState> => {
	return enqueueStateUpdate(packageIdentifier, async () => {
		const state = await readPackageState(packageIdentifier);
		mutator(state);
		await writePackageState(state);
		return state;
	});
};

export const listPackageStates = async (): Promise<PackageState[]> => {
	await ensureDirectory(packagesDirectory());
	const entries = await readdir(packagesDirectory(), { withFileTypes: true });
	const states: PackageState[] = [];

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;

		try {
			states.push(await readPackageState(entry.name));
		} catch {
			// Ignore incomplete or invalid package directories.
		}
	}

	return states.sort((first, second) => second.createdAt.localeCompare(first.createdAt));
};

export const questionsPath = (packageIdentifier: string): string => path.join(packageDirectory(packageIdentifier), "questions.json");

export const readQuestions = async (packageIdentifier: string): Promise<Question[]> => {
	return readJson<Question[]>(questionsPath(packageIdentifier), []);
};

export const writeQuestions = async (packageIdentifier: string, questions: Question[]): Promise<void> => {
	await writeJson(questionsPath(packageIdentifier), questions);
};

const questionUpdateQueues = new Map<string, Promise<unknown>>();

export const updateQuestions = async <Value>(
	packageIdentifier: string,
	mutator: (questions: Question[]) => Value | Promise<Value>
): Promise<Value> => {
	const previous = questionUpdateQueues.get(packageIdentifier) ?? Promise.resolve();

	const task = async (): Promise<Value> => {
		const questions = await readQuestions(packageIdentifier);
		const result = await mutator(questions);
		await writeQuestions(packageIdentifier, questions);
		return result;
	};

	const next = previous.then(task, task);
	questionUpdateQueues.set(packageIdentifier, next.catch(() => undefined));
	return next;
};

export const settingsPath = (): string => path.join(config.storageDirectory, "settings.json");

export const promptsPath = (): string => path.join(config.storageDirectory, "prompts.json");

export const defaultSettings = (): Settings => ({
	ocrModel: config.ocrModel,
	ocrEngine: config.ocrEngine,
	writingModel: config.writingModel,
	verificationModel: config.verificationModel,
	ocrConcurrency: config.ocrConcurrency,
	writingConcurrency: config.writingConcurrency,
	batchPollIntervalSeconds: config.batchPollIntervalSeconds
});

export const readSettings = async (): Promise<Settings> => {
	const storedSettings = await readJson<Partial<Settings>>(settingsPath(), {});

	return {
		...defaultSettings(),
		...storedSettings
	};
};

export const writeSettings = async (settings: Settings): Promise<void> => {
	await writeJson(settingsPath(), settings);
};

export const readDefaultPrompts = async (): Promise<PromptDefinition[]> => {
	return readRequiredJson<PromptDefinition[]>(path.join(config.promptsDirectory, "defaults.json"));
};

export const readPrompts = async (): Promise<PromptDefinition[]> => {
	const prompts = await readJson<PromptDefinition[]>(promptsPath(), []);

	if (prompts.length > 0) return prompts;

	const defaultPrompts = await readDefaultPrompts();
	await writeJson(promptsPath(), defaultPrompts);
	return defaultPrompts;
};

export const writePrompts = async (prompts: PromptDefinition[]): Promise<void> => {
	await writeJson(promptsPath(), prompts);
};

export const initializeStorage = async (): Promise<void> => {
	await ensureDirectory(config.storageDirectory);
	await ensureDirectory(packagesDirectory());
	await ensureDirectory(path.join(config.storageDirectory, "exports"));
	await readPrompts();
	await writeSettings(await readSettings());
};

export const appendPackageLog = async (packageIdentifier: string, entry: Record<string, unknown>): Promise<void> => {
	await ensureDirectory(logDirectory(packageIdentifier));
	const line = JSON.stringify({
		timestamp: new Date().toISOString(),
		...entry
	});

	await appendFile(path.join(logDirectory(packageIdentifier), "run.jsonl"), `${line}\n`, "utf8");
};

export const readPackageLog = async (packageIdentifier: string, maximumLines: number): Promise<string> => {
	try {
		const content = await readFile(path.join(logDirectory(packageIdentifier), "run.jsonl"), "utf8");
		const lines = content.trimEnd().split("\n");
		return lines.slice(Math.max(0, lines.length - maximumLines)).join("\n");
	} catch {
		return "";
	}
};

export const sanitizeFilename = (filename: string): string => {
	const sanitized = path.basename(filename)
		.replaceAll(/[^a-zA-Z0-9._-]/g, "_")
		.replaceAll(/^\.+/g, "")
		.slice(0, 160);

	return sanitized || "document";
};

export const resolveWithin = (directory: string, relativePath: string): string => {
	const resolvedDirectory = path.resolve(directory);
	const resolvedPath = path.resolve(directory, relativePath);

	if (resolvedPath !== resolvedDirectory && !resolvedPath.startsWith(`${resolvedDirectory}${path.sep}`)) {
		throw new Error("Invalid path.");
	}

	return resolvedPath;
};

export const updateDocumentState = async (
	packageIdentifier: string,
	documentIdentifier: string,
	update: (document: DocumentState) => void
): Promise<PackageState> => {
	const state = await readPackageState(packageIdentifier);
	const document = state.documents.find((candidate) => candidate.identifier === documentIdentifier);

	if (!document) throw new Error(`Document not found: ${documentIdentifier}`);

	update(document);
	await writePackageState(state);
	return state;
};
