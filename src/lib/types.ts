export type ProcessingMode = "sequential" | "parallel" | "batch";

export type OcrEngine = "native" | "mistral-ocr";

export type PackageStatus =
	| "created"
	| "ocr"
	| "verification"
	| "questions"
	| "writing"
	| "waiting_for_input"
	| "completed"
	| "paused"
	| "interrupted"
	| "failed"
	| "cancelled";

export type DocumentStageStatus = "pending" | "running" | "completed" | "failed";

export interface UsageState {
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	costUsd: number;
};

export interface DocumentState {
	identifier: string;
	filename: string;
	storedFilename: string;
	pageCount: number;
	ocrStatus: DocumentStageStatus;
	verificationStatus: DocumentStageStatus;
	writingStatus: DocumentStageStatus;
	ocrPagesCompleted: number;
	costUsd: number;
	error?: string;
};

export interface BatchRequestDescription {
	documentIdentifier: string;
	partNumber: number;
	partCount: number;
};

export interface OcrBatchRequestDescription {
	documentIdentifier: string;
	pageNumber: number;
};

export interface PackageState {
	identifier: string;
	name: string;
	status: PackageStatus;
	mode: ProcessingMode;
	promptIdentifier: string;
	enableLlmAudit: boolean;
	createdAt: string;
	updatedAt: string;
	documents: DocumentState[];
	costUsd: number;
	error?: string;
	batchIdentifier?: string;
	batchStatus?: string;
	batchRequestMap?: Record<string, BatchRequestDescription>;
	batchCostRecorded?: boolean;
	ocrBatchIdentifier?: string;
	ocrBatchStatus?: string;
	ocrBatchRequestMap?: Record<string, OcrBatchRequestDescription>;
	ocrBatchCostRecorded?: boolean;
	currentStep?: string;
};

export type QuestionKind = "ocr" | "verification" | "writing";

export interface Question {
	identifier: string;
	documentIdentifier: string;
	pageNumber: number;
	kind: QuestionKind;
	question: string;
	context: string;
	options?: string[];
	answer?: string;
	status: "open" | "answered" | "dismissed";
	createdAt: string;
	answeredAt?: string;
};

export interface PromptDefinition {
	identifier: string;
	name: string;
	phase: "writing" | "verification";
	content: string;
	isDefault: boolean;
};

export interface Settings {
	ocrModel: string;
	ocrEngine: OcrEngine;
	writingModel: string;
	verificationModel: string;
	ocrConcurrency: number;
	writingConcurrency: number;
	batchPollIntervalSeconds: number;
};

export interface OcrImage {
	filename: string;
	mediaType: string;
	url?: string;
};

export interface OcrPageResult {
	documentIdentifier: string;
	pageNumber: number;
	text: string;
	images: OcrImage[];
	usage: UsageState;
	model: string;
	engine?: OcrEngine;
	createdAt: string;
};

export interface VerificationPageResult {
	pageNumber: number;
	flags: string[];
	audit?: {
		doubts: Array<{
			question: string;
			context: string;
			severity: "low" | "medium" | "high";
		}>;
	};
};

export interface VerificationResult {
	documentIdentifier: string;
	pages: VerificationPageResult[];
	questionIdentifiers: string[];
	createdAt: string;
};

export interface AgentToolCall {
	id: string;
	name: string;
	arguments: string;
};

export interface AgentMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string;
	toolCalls?: AgentToolCall[];
	toolCallId?: string;
};

export interface PendingQuestion {
	questionIdentifier: string;
	toolCallId: string;
};

export interface WritingSession {
	documentIdentifier: string;
	messages: AgentMessage[];
	pendingQuestions: PendingQuestion[];
	finished: boolean;
	writtenDocuments: string[];
};

export interface OcrPageSummary {
	pageNumber: number;
	characterCount: number;
	imageCount: number;
	engine?: OcrEngine;
	flags: string[];
};
