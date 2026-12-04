import path from "node:path";
import { fileURLToPath } from "node:url";

import { secrets } from "./secrets.ts";
import type { OcrEngine } from "./lib/types.ts";

const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.dirname(sourceDirectory);

export const config = {
	port: Number(process.env.PORT ?? 4310),
	storageDirectory: process.env.CLEANOCR_STORAGE ?? path.join(projectDirectory, "storage"),
	webDirectory: path.join(sourceDirectory, "web"),
	promptsDirectory: path.join(sourceDirectory, "prompts"),

	openRouterApiKey: process.env.OPENROUTER_API_KEY ?? secrets.openRouterApiKey,
	openRouterBaseUrl: "https://openrouter.ai/api/v1",
	openRouterAppUrl: "https://github.com/Wixonic/CleanOCR",
	openRouterAppTitle: "CleanOCR",

	ocrModel: "openai/gpt-6-luna",
	ocrEngine: "native" as OcrEngine,
	writingModel: "openai/gpt-6-luna",
	verificationModel: "openai/gpt-6-luna",

	ocrConcurrency: 4,
	writingConcurrency: 3,
	batchPollIntervalSeconds: 30,

	maximumUploadBytes: 200 * 1024 * 1024,
	maximumBodyBytes: 2 * 1024 * 1024,
	maximumPageCharacters: 120000
};