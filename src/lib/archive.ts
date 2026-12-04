import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { zipSync } from "fflate";

import { config } from "../config.ts";
import {
	ensureDirectory,
	outputDirectory,
	packageDirectory,
	readPackageState,
	readPrompts,
	readQuestions,
	sanitizeFilename
} from "./storage.ts";

const addDirectory = async (
	files: Record<string, Uint8Array>,
	absoluteDirectory: string,
	archivePrefix: string
): Promise<void> => {
	let entries;

	try {
		entries = await readdir(absoluteDirectory, { withFileTypes: true });
	} catch {
		return;
	}

	for (const entry of entries) {
		const absolutePath = path.join(absoluteDirectory, entry.name);
		const archivePath = `${archivePrefix}/${entry.name}`;

		if (entry.isDirectory()) {
			await addDirectory(files, absolutePath, archivePath);
			continue;
		}

		try {
			files[archivePath] = new Uint8Array(await readFile(absolutePath));
		} catch {
			// Ignore files that disappear during the export.
		}
	}
};

const uniqueKey = (files: Record<string, Uint8Array>, key: string, suffix: string): string => {
	if (!(key in files)) return key;

	const extension = path.extname(key);
	const base = key.slice(0, key.length - extension.length);
	return `${base}-${suffix}${extension}`;
};

export const createPackageArchive = async (packageIdentifier: string): Promise<Uint8Array> => {
	const state = await readPackageState(packageIdentifier);
	const questions = await readQuestions(packageIdentifier);
	const prompts = await readPrompts();
	const usedPrompt = prompts.find((prompt) => prompt.identifier === state.promptIdentifier);

	const files: Record<string, Uint8Array> = {};
	const encoder = new TextEncoder();

	for (const document of state.documents) {
		try {
			const originalBytes = await readFile(path.join(packageDirectory(packageIdentifier), "originals", document.storedFilename));
			const key = uniqueKey(files, `originals/${sanitizeFilename(document.filename)}`, document.identifier.slice(0, 8));
			files[key] = new Uint8Array(originalBytes);
		} catch {
			// The original may be missing if the package was created manually.
		}

		await addDirectory(
			files,
			path.join(packageDirectory(packageIdentifier), "documents", document.identifier, "pages"),
			`documents/${document.identifier}/pages`
		);

		await addDirectory(
			files,
			path.join(packageDirectory(packageIdentifier), "documents", document.identifier, "assets"),
			`documents/${document.identifier}/assets`
		);

		await addDirectory(
			files,
			path.join(packageDirectory(packageIdentifier), "documents", document.identifier, "ocr"),
			`ocr/${document.identifier}`
		);
	}

	await addDirectory(
		files,
		path.join(packageDirectory(packageIdentifier), "verification"),
		"verification"
	);

	await addDirectory(files, outputDirectory(packageIdentifier), "output");
	await addDirectory(files, path.join(packageDirectory(packageIdentifier), "logs"), "logs");

	files["questions.json"] = encoder.encode(JSON.stringify(questions, null, "\t"));
	files["answers.json"] = encoder.encode(JSON.stringify(questions.map((question) => ({
		identifier: question.identifier,
		documentIdentifier: question.documentIdentifier,
		pageNumber: question.pageNumber,
		kind: question.kind,
		question: question.question,
		status: question.status,
		answer: question.answer ?? null,
		answeredAt: question.answeredAt ?? null
	})), null, "\t"));
	files["prompts.json"] = encoder.encode(JSON.stringify(prompts, null, "\t"));

	if (usedPrompt) {
		files["used-prompt.json"] = encoder.encode(JSON.stringify(usedPrompt, null, "\t"));
	}

	files["manifest.json"] = encoder.encode(JSON.stringify({
		exportedAt: new Date().toISOString(),
		package: state,
		promptIdentifier: state.promptIdentifier,
		questionCounts: {
			open: questions.filter((question) => question.status === "open").length,
			answered: questions.filter((question) => question.status === "answered").length,
			dismissed: questions.filter((question) => question.status === "dismissed").length
		}
	}, null, "\t"));

	files["README.txt"] = encoder.encode(`CleanOCR export

Package: ${state.name}
Exported: ${new Date().toISOString()}
Mode: ${state.mode}
Cost: $${state.costUsd.toFixed(4)}

Contents:
- originals/       Source PDF files
- documents/       Split page PDFs and extracted images
- ocr/             OCR text, one Markdown and one JSON file per page
- verification/    Verification results
- output/          Final Markdown course documents
- questions.json   All questions and answers
- answers.json     Answers in a compact form
- prompts.json     All configured prompts
- used-prompt.json The writing prompt used for this package
- logs/            Run logs
- manifest.json    Machine-readable export metadata
`);

	const archive = zipSync(files, { level: 6 });
	const exportDirectory = path.join(config.storageDirectory, "exports");
	await ensureDirectory(exportDirectory);

	const timestamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
	await writeFile(path.join(exportDirectory, `${state.identifier}-${timestamp}.zip`), archive);

	return archive;
};
