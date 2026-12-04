import { logger } from "./logger.ts";
import { runBatchRevision, runBatchWriting } from "./batch.ts";
import { runOcrForPackage } from "./ocr.ts";
import { allQuestionsAnswered, getOpenQuestions } from "./questions.ts";
import {
	appendPackageLog,
	listPackageStates,
	readPackageState,
	writePackageState
} from "./storage.ts";
import { runVerificationForPackage } from "./verification.ts";
import { runWritingForPackage } from "./writer.ts";
import type { PackageState } from "./types.ts";

interface ActiveJob {
	controller: AbortController;
	intent: "pause" | "cancel" | null;
};

const activeJobs = new Map<string, ActiveJob>();

export const isPackageActive = (packageIdentifier: string): boolean => {
	return activeJobs.has(packageIdentifier);
};

const setStatus = async (
	packageIdentifier: string,
	status: PackageState["status"],
	currentStep: string,
	error?: string
): Promise<void> => {
	const state = await readPackageState(packageIdentifier);
	state.status = status;
	state.currentStep = currentStep;
	state.error = error;
	await writePackageState(state);
};

const runPackage = async (packageIdentifier: string, job: ActiveJob): Promise<void> => {
	let state = await readPackageState(packageIdentifier);

	const needsOcr = state.documents.some((document) => document.ocrStatus !== "completed");

	if (needsOcr) {
		await runOcrForPackage(packageIdentifier, {
			signal: job.controller.signal
		});

		state = await readPackageState(packageIdentifier);
	}

	const needsVerification = state.documents.some((document) => document.verificationStatus !== "completed");

	if (needsVerification) {
		await runVerificationForPackage(packageIdentifier, job.controller.signal);
		state = await readPackageState(packageIdentifier);
	}

	const openQuestions = await getOpenQuestions(packageIdentifier);
	const questionsAnswered = await allQuestionsAnswered(packageIdentifier);

	if (state.mode === "batch") {
		const batchFinished = state.batchIdentifier !== undefined
			&& state.batchStatus === "completed"
			&& state.documents.every((document) => document.writingStatus === "completed");

		if (!batchFinished) {
			await runBatchWriting(packageIdentifier, job.controller.signal);

			const finalState = await readPackageState(packageIdentifier);
			const finalOpenQuestions = await getOpenQuestions(packageIdentifier);

			if (finalOpenQuestions.length > 0 && finalState.status === "completed") {
				await setStatus(packageIdentifier, "questions", "Waiting for answers");
			}

			return;
		}

		if (openQuestions.length > 0 && !questionsAnswered) {
			await setStatus(packageIdentifier, "questions", "Waiting for answers");
			return;
		}

		await runBatchRevision(packageIdentifier, job.controller.signal);
		return;
	}

	if (openQuestions.length > 0 && !questionsAnswered) {
		await setStatus(packageIdentifier, "questions", "Waiting for answers");
		return;
	}

	await runWritingForPackage(packageIdentifier, job.controller.signal);
};

export const startPackage = async (packageIdentifier: string): Promise<void> => {
	if (activeJobs.has(packageIdentifier)) {
		throw new Error("A job is already running for this package.");
	}

	const job: ActiveJob = {
		controller: new AbortController(),
		intent: null
	};

	activeJobs.set(packageIdentifier, job);

	try {
		const state = await readPackageState(packageIdentifier);

		if (state.status === "completed") {
			throw new Error("This package is already completed.");
		}

		if (state.documents.length === 0) {
			throw new Error("Add at least one PDF before starting.");
		}

		await appendPackageLog(packageIdentifier, {
			event: "job_started",
			mode: state.mode
		});

		void runPackage(packageIdentifier, job)
			.catch(async (error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);

				if (job.intent === "pause") {
					await setStatus(packageIdentifier, "paused", "Paused");
				} else if (job.intent === "cancel") {
					await setStatus(packageIdentifier, "cancelled", "Cancelled");
				} else {
					await setStatus(packageIdentifier, "failed", "Failed", message);
				}

				await appendPackageLog(packageIdentifier, {
					event: "job_failed",
					intent: job.intent,
					error: message
				});

				if (job.intent === null) logger.error(`Package ${packageIdentifier} failed.`, error);
			})
			.finally(() => {
				activeJobs.delete(packageIdentifier);
			});
	} catch (error) {
		activeJobs.delete(packageIdentifier);
		throw error;
	}
};

export const pausePackage = async (packageIdentifier: string): Promise<void> => {
	const job = activeJobs.get(packageIdentifier);

	if (!job) throw new Error("No job is running for this package.");

	job.intent = "pause";
	job.controller.abort();
};

export const cancelPackage = async (packageIdentifier: string): Promise<void> => {
	const job = activeJobs.get(packageIdentifier);

	if (job) {
		job.intent = "cancel";
		job.controller.abort();
		return;
	}

	const state = await readPackageState(packageIdentifier);

	if (state.status === "completed") throw new Error("This package is already completed.");

	state.status = "cancelled";
	state.currentStep = "Cancelled";
	await writePackageState(state);
};

export const resumePackage = async (packageIdentifier: string): Promise<void> => {
	if (activeJobs.has(packageIdentifier)) {
		throw new Error("A job is already running for this package.");
	}

	await startPackage(packageIdentifier);
};

export const markInterruptedPackages = async (): Promise<void> => {
	const states = await listPackageStates();
	const runningStatuses = new Set(["ocr", "verification", "writing"]);

	for (const state of states) {
		if (!runningStatuses.has(state.status)) continue;

		state.status = "interrupted";
		state.currentStep = "Interrupted by a server restart";
		await writePackageState(state);
	}
};
