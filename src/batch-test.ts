import { readFile } from "node:fs/promises";

import { config } from "./config.ts";

const pdfPath = "../storage/packages/cc4b3149-5303-4bcc-a577-4f3aa28a1c81/originals/04ce4fbf-b29a-44c5-9553-bb8155747a73.pdf";
const bytes = await readFile(pdfPath);
const base64Pdf = bytes.toString("base64");

const headers = {
	"Authorization": `Bearer ${config.openRouterApiKey}`,
	"Content-Type": "application/json",
	"HTTP-Referer": config.openRouterAppUrl,
	"X-Title": config.openRouterAppTitle
};

const body = {
	endpoint: "/v1/chat/completions",
	model: config.ocrModel,
	requests: [
		{
			custom_id: "ocr-test-page",
			body: {
				model: config.ocrModel,
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "Transcribe every piece of text visible in this PDF page as Markdown. Return only the transcription."
							},
							{
								type: "file",
								file: {
									filename: "test-page.pdf",
									file_data: `data:application/pdf;base64,${base64Pdf}`
								}
							}
						]
					}
				],
				max_tokens: 16000,
				temperature: 0
			}
		}
	]
};

const submit = await fetch(`${config.openRouterBaseUrl}/batches`, {
	method: "POST",
	headers,
	body: JSON.stringify(body)
});
const submitText = await submit.text();
console.log("submit", submit.status, submitText.slice(0, 500));

if (!submit.ok) process.exit(1);

const batch = JSON.parse(submitText) as { id: string };
const deadline = Date.now() + 150_000;

while (Date.now() < deadline) {
	await new Promise((resolve) => setTimeout(resolve, 5000));

	const response = await fetch(`${config.openRouterBaseUrl}/batches/${batch.id}`, { headers });
	const text = await response.text();
	const info = JSON.parse(text) as {
		status: string;
		request_counts?: { completed: number; failed: number; total: number };
		usage?: { cost: number };
		error?: { message: string };
		results?: Array<{
			custom_id: string;
			error?: { message: string };
			response?: { body?: { choices?: Array<{ message?: { content?: string } }> } };
		}>;
	};

	console.log("poll", info.status, info.request_counts, info.usage?.cost ?? 0);

	if (["completed", "failed", "expired", "cancelled"].includes(info.status)) {
		if (info.error) console.log("error", info.error.message);

		for (const result of info.results ?? []) {
			console.log("row", result.custom_id, "rowError", result.error?.message ?? "none");
			const content = result.response?.body?.choices?.[0]?.message?.content;
			console.log("contentChars", typeof content === "string" ? content.length : "none");
			console.log("preview", typeof content === "string" ? content.slice(0, 100).replaceAll("\n", " | ") : "");
		}

		break;
	}
}
