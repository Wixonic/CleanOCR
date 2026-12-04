import { config } from "./config.ts";
import { createHttpServer } from "./lib/http.ts";
import { logger } from "./lib/logger.ts";
import { markInterruptedPackages } from "./lib/pipeline.ts";
import { initializeStorage } from "./lib/storage.ts";

const main = async (): Promise<void> => {
	await initializeStorage();
	await markInterruptedPackages();

	if (!config.openRouterApiKey) {
		logger.warn("OpenRouter API key is missing. OCR and writing will fail until it is configured.");
	}

	const server = createHttpServer();

	server.listen(config.port, () => {
		logger.info(`CleanOCR is running at http://localhost:${config.port}`);
		logger.info(`Storage: ${config.storageDirectory}`);
	});

	const shutdown = (): void => {
		logger.info("Shutting down...");
		server.close(() => process.exit(0));
	};

	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
};

main().catch((error: unknown) => {
	logger.error("CleanOCR failed to start.", error);
	process.exit(1);
});
