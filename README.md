# Clean OCR

> [!CAUTION]
> **This application has not been checked entirely.**<br />
> While it should work as I use it regularly, it has been **fully vibecoded** using `DeepSeek v4.1 Flash (and v4.1 Flash 1017)`.

Web app that turns course PDFs into clean Markdown courses.
It uses OpenRouter for OCR, verification, and writing, asks you whenever the source is ambiguous, and exports a ZIP with every artifact.

## Requirements

- Node.js 26 or newer
- An OpenRouter API key

## Setup

```sh
cd src
npm install
```

Set the key in one of two ways:

```sh
export OPENROUTER_API_KEY="sk-or-..."
```

Or edit `src/secrets.ts`:

```ts
export const secrets = {
	openRouterApiKey: "sk-or-..."
};
```

## Run

```sh
cd src
npm start
```

Open <http://localhost:4310>.

For development with automatic restart:

```sh
cd src
npm run dev
```

Useful environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4310` | HTTP port |
| `CLEANOCR_STORAGE` | `storage/` | Package and export storage directory |
| `OPENROUTER_API_KEY` | empty | OpenRouter key, overrides `src/secrets.ts` |

## How it works

1. **Package** — create one package per course and upload one or more PDFs.
2. **OCR** — each PDF is split page by page with `pdf-lib`, then sent to the OCR model. By default the model reads each page natively, with an automatic fallback to Mistral OCR when the native route fails. Every page is stored separately so long courses can resume.
3. **Verification** — deterministic checks flag empty, short, noisy, or repeated pages. Optionally, a vision audit compares page images with the OCR text.
4. **Questions** — doubts are shown in the interface. Writing waits until you answer or dismiss them.
5. **Writing** — the writing model produces one or more Markdown documents using only the OCR as its source.
6. **Export** — download a ZIP with originals, page PDFs, OCR text, images, verification results, questions and answers, the used prompt, logs, and final Markdown.

## Processing modes

- **Sequential** — one document at a time. Lowest cost and easiest to follow.
- **Parallel** — several documents at once, using the configured writing concurrency.
- **Batch** — submits OCR pages as a native batch (when the OCR engine is model-native), then one batch request per document chunk for writing, waits for the results, and applies your answers in a revision pass. Questions are deferred until the batch drafts are ready.

OCR batching only works with the model-native engine. With **Mistral OCR only**, OCR runs synchronously because OpenRouter's batch API cannot run the `file-parser` plugin. Pages that fail in the native batch are retried with Mistral OCR.

Batch jobs can stay queued for a while. CleanOCR polls OpenRouter in the background, so you can close the browser and come back later. If a batch fails or returns incomplete results, start the package again to resubmit it.

## Interface

The interface has three views:

- **Packages** — create a package, upload PDFs, follow progress, start, pause, resume, cancel, export, or delete.
- **Package detail** — answer questions, inspect OCR page by page, read final documents, and check the run log.
- **Settings** — choose models, OCR engine, concurrency, batch polling, and manage writing and verification prompts.

The UI polls the server; it does not stream tokens or run a live chat.

## Storage

```text
storage/
├── settings.json
├── prompts.json
├── packages/
│   └── <package-id>/
│       ├── package.json
│       ├── questions.json
│       ├── originals/
│       ├── documents/<document-id>/{pages,ocr,assets}
│       ├── verification/
│       ├── sessions/
│       ├── output/
│       └── logs/run.jsonl
└── exports/
```

## Notes

- The writing prompt is editable. Defaults live in `src/prompts/defaults.json`.
- The OCR trigger model is `openai/gpt-6-luna`. The OCR engine can be set to model-native (with a Mistral OCR fallback) or Mistral OCR only. Models can be changed in Settings.
- The app never invents content. If the OCR is ambiguous and the answer matters, it asks you.
- API keys are read from the environment or `src/secrets.ts`. The interface only reports whether a key is configured.
