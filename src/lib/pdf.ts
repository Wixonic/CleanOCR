import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { PDFDocument } from "pdf-lib";

import { ensureDirectory } from "./storage.ts";

export const readPdfPageCount = async (pdfBytes: Uint8Array): Promise<number> => {
	const document = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
	return document.getPageCount();
};

export const pageNumberToFilename = (pageNumber: number): string => `page-${String(pageNumber).padStart(3, "0")}`;

export const splitPdfIntoPages = async (pdfBytes: Uint8Array, outputDirectory: string): Promise<number> => {
	const sourceDocument = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
	const pageCount = sourceDocument.getPageCount();

	await ensureDirectory(outputDirectory);

	for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
		const targetDocument = await PDFDocument.create();
		const [page] = await targetDocument.copyPages(sourceDocument, [pageIndex]);

		if (!page) throw new Error(`Could not copy page ${pageIndex + 1}.`);

		targetDocument.addPage(page);
		const pageBytes = await targetDocument.save();
		await writeFile(path.join(outputDirectory, `${pageNumberToFilename(pageIndex + 1)}.pdf`), pageBytes);
	}

	return pageCount;
};

export const readPagePdf = async (pageDirectory: string, pageNumber: number): Promise<Uint8Array> => {
	return new Uint8Array(await readFile(path.join(pageDirectory, `${pageNumberToFilename(pageNumber)}.pdf`)));
};
