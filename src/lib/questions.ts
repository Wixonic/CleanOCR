import { createHash, randomUUID } from "node:crypto";

import { readQuestions, updateQuestions } from "./storage.ts";
import type { Question, QuestionKind } from "./types.ts";

export interface CreateQuestionInput {
	documentIdentifier: string;
	pageNumber: number;
	kind: QuestionKind;
	question: string;
	context: string;
	options?: string[];
	identifier?: string;
};

export const makeQuestionIdentifier = (...parts: string[]): string => {
	return createHash("sha1").update(parts.join("\u0000")).digest("hex").slice(0, 16);
};

export const createQuestion = async (packageIdentifier: string, input: CreateQuestionInput): Promise<Question> => {
	return updateQuestions(packageIdentifier, (questions) => {
		const identifier = input.identifier ?? randomUUID();
		const existingQuestion = questions.find((question) => question.identifier === identifier);

		if (existingQuestion) return existingQuestion;

		const question: Question = {
			identifier,
			documentIdentifier: input.documentIdentifier,
			pageNumber: input.pageNumber,
			kind: input.kind,
			question: input.question,
			context: input.context,
			options: input.options,
			status: "open",
			createdAt: new Date().toISOString()
		};

		questions.push(question);
		return question;
	});
};

export const getOpenQuestions = async (packageIdentifier: string): Promise<Question[]> => {
	return (await readQuestions(packageIdentifier)).filter((question) => question.status === "open");
};

export const allQuestionsAnswered = async (packageIdentifier: string): Promise<boolean> => {
	return (await getOpenQuestions(packageIdentifier)).length === 0;
};

export const answerQuestion = async (
	packageIdentifier: string,
	questionIdentifier: string,
	answer: string,
	dismissed: boolean
): Promise<Question> => {
	return updateQuestions(packageIdentifier, (questions) => {
		const question = questions.find((candidate) => candidate.identifier === questionIdentifier);

		if (!question) throw new Error("Question not found.");

		question.answer = answer;
		question.status = dismissed ? "dismissed" : "answered";
		question.answeredAt = new Date().toISOString();

		return question;
	});
};
