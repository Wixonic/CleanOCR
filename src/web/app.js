const app = document.querySelector("#app");

const state = {
	packages: [],
	prompts: [],
	settings: null,
	detail: null,
	editingPrompt: null,
	message: "",
	busy: false,
	refreshing: false,
	openDetails: new Set(),
	packagesSignature: null,
	detailSignature: null,
	settingsSignature: null,
	pageCache: new Map(),
	outputCache: new Map(),
	createDraft: {
		files: [],
		name: "",
		mode: "sequential",
		promptIdentifier: "",
		enableLlmAudit: false
	}
};

const escapeHtml = (value) => {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
};

const api = async (path, options = {}) => {
	const response = await fetch(path, options);
	const contentType = response.headers.get("content-type") ?? "";

	if (!response.ok) {
		let message = `${response.status} ${response.statusText}`;

		if (contentType.includes("application/json")) {
			const body = await response.json().catch(() => null);
			if (body && typeof body.error === "string") message = body.error;
		}

		throw new Error(message);
	}

	if (contentType.includes("application/json")) return response.json();
	return response.text();
};

const postJson = (path, body) => {
	return api(path, {
		method: "POST",
		headers: {
			"Content-Type": "application/json"
		},
		body: JSON.stringify(body)
	});
};

const putJson = (path, body) => {
	return api(path, {
		method: "PUT",
		headers: {
			"Content-Type": "application/json"
		},
		body: JSON.stringify(body)
	});
};

const parseRoute = () => {
	const parts = location.hash.replace(/^#/, "").split("/").filter((part) => part.length > 0);

	if (parts[0] === "packages" && parts[1]) return { view: "detail", identifier: parts[1] };
	if (parts[0] === "settings") return { view: "settings" };

	return { view: "packages" };
};

const statusLabels = {
	created: "Created",
	ocr: "OCR",
	verification: "Verification",
	questions: "Questions",
	writing: "Writing",
	waiting_for_input: "Waiting for answers",
	completed: "Completed",
	paused: "Paused",
	interrupted: "Interrupted",
	failed: "Failed",
	cancelled: "Cancelled"
};

const modeLabels = {
	sequential: "Sequential",
	parallel: "Parallel",
	batch: "Batch"
};

const formatStatus = (status) => statusLabels[status] ?? status;
const formatMode = (mode) => modeLabels[mode] ?? mode;
const formatCost = (cost) => `$${Number(cost ?? 0).toFixed(4)}`;

const progressText = (packageState) => {
	const documents = packageState.documents ?? [];
	const totalPages = documents.reduce((total, document) => total + (document.pageCount ?? 0), 0);
	const completedPages = documents.reduce((total, document) => total + (document.ocrPagesCompleted ?? 0), 0);
	const completedDocuments = documents.filter((document) => document.writingStatus === "completed").length;

	return `OCR ${completedPages}/${totalPages} pages · Writing ${completedDocuments}/${documents.length} documents`;
};

const actionButton = (action, identifier, label) => {
	return `<button type="button" data-action="${action}" data-id="${escapeHtml(identifier)}">${escapeHtml(label)}</button>`;
};

const renderPackageActions = (packageState) => {
	const status = packageState.status;
	const active = packageState.active === true;
	const actions = [];

	if (status === "created" || status === "failed" || status === "cancelled") {
		actions.push(actionButton("start", packageState.identifier, "Start"));
	}

	if (status === "paused" || status === "interrupted" || status === "questions" || status === "waiting_for_input") {
		actions.push(actionButton("resume", packageState.identifier, "Resume"));
	}

	if (active || status === "ocr" || status === "verification" || status === "writing") {
		actions.push(actionButton("pause", packageState.identifier, "Pause"));
	}

	if (active || !["completed", "cancelled"].includes(status)) {
		actions.push(actionButton("cancel", packageState.identifier, "Cancel"));
	}

	actions.push(`<a href="/api/packages/${encodeURIComponent(packageState.identifier)}/export.zip">Export ZIP</a>`);

	if (!active) {
		actions.push(actionButton("delete-package", packageState.identifier, "Delete"));
	}

	return `<div class="actions">${actions.join("")}</div>`;
};

const resetCreateDraft = () => {
	state.createDraft = {
		files: [],
		name: "",
		mode: "sequential",
		promptIdentifier: "",
		enableLlmAudit: false
	};
};

const captureCreateDraft = () => {
	const form = document.querySelector("#create-package");
	if (!(form instanceof HTMLFormElement)) return;

	const nameInput = form.elements.namedItem("name");
	if (nameInput instanceof HTMLInputElement) state.createDraft.name = nameInput.value;

	const modeSelect = form.elements.namedItem("mode");
	if (modeSelect instanceof HTMLSelectElement) state.createDraft.mode = modeSelect.value;

	const promptSelect = form.elements.namedItem("promptIdentifier");
	if (promptSelect instanceof HTMLSelectElement) state.createDraft.promptIdentifier = promptSelect.value;

	const auditInput = form.elements.namedItem("enableLlmAudit");
	if (auditInput instanceof HTMLInputElement) state.createDraft.enableLlmAudit = auditInput.checked;

	const filesInput = form.elements.namedItem("files");

	if (filesInput instanceof HTMLInputElement && filesInput.files && filesInput.files.length > 0) {
		state.createDraft.files = [...filesInput.files];
	}
};

const restoreCreateDraft = () => {
	const form = document.querySelector("#create-package");
	if (!(form instanceof HTMLFormElement)) return;

	const draft = state.createDraft;

	const nameInput = form.elements.namedItem("name");
	if (nameInput instanceof HTMLInputElement) nameInput.value = draft.name;

	const modeSelect = form.elements.namedItem("mode");
	if (modeSelect instanceof HTMLSelectElement && draft.mode.length > 0) modeSelect.value = draft.mode;

	const promptSelect = form.elements.namedItem("promptIdentifier");

	if (promptSelect instanceof HTMLSelectElement && draft.promptIdentifier.length > 0) {
		const hasOption = [...promptSelect.options].some((option) => option.value === draft.promptIdentifier);
		if (hasOption) promptSelect.value = draft.promptIdentifier;
	}

	const auditInput = form.elements.namedItem("enableLlmAudit");
	if (auditInput instanceof HTMLInputElement) auditInput.checked = draft.enableLlmAudit;

	const filesInput = form.elements.namedItem("files");

	if (filesInput instanceof HTMLInputElement && draft.files.length > 0) {
		const transfer = new DataTransfer();
		for (const file of draft.files) transfer.items.add(file);
		filesInput.files = transfer.files;
	}
};

const renderPackagesTable = () => {
	const rows = state.packages.map((packageState) => {
		return `<tr>
			<td><a href="#/packages/${encodeURIComponent(packageState.identifier)}">${escapeHtml(packageState.name)}</a></td>
			<td>${escapeHtml(formatMode(packageState.mode))}</td>
			<td>${escapeHtml(formatStatus(packageState.status))}${packageState.active ? " (active)" : ""}</td>
			<td>${escapeHtml(progressText(packageState))}<br><span class="muted">${escapeHtml(packageState.currentStep ?? "")}</span></td>
			<td>${formatCost(packageState.costUsd)}</td>
			<td>${renderPackageActions(packageState)}</td>
		</tr>`;
	}).join("");

	return state.packages.length === 0
		? `<p class="muted">No packages yet.</p>`
		: `<table>
			<thead>
				<tr><th>Name</th><th>Mode</th><th>Status</th><th>Progress</th><th>Cost</th><th>Actions</th></tr>
			</thead>
			<tbody>${rows}</tbody>
		</table>`;
};

const renderPackagesView = () => {
	const writingPrompts = state.prompts.filter((prompt) => prompt.phase === "writing");
	const draft = state.createDraft;

	const modeOptions = Object.entries(modeLabels)
		.map(([value, label]) => `<option value="${value}"${value === draft.mode ? " selected" : ""}>${escapeHtml(label)}</option>`)
		.join("");

	const promptOptions = writingPrompts.map((prompt) => {
		const selected = draft.promptIdentifier.length > 0
			? prompt.identifier === draft.promptIdentifier
			: prompt.isDefault === true;

		return `<option value="${escapeHtml(prompt.identifier)}"${selected ? " selected" : ""}>${escapeHtml(prompt.name)}</option>`;
	}).join("");

	const createForm = writingPrompts.length === 0
		? `<p class="error">Create a writing prompt in Settings before adding a package.</p>`
		: `<form id="create-package">
			<label>Name <input name="name" value="${escapeHtml(draft.name)}" required></label>
			<label>Mode
				<select name="mode">${modeOptions}</select>
			</label>
			<label>Writing prompt
				<select name="promptIdentifier">${promptOptions}</select>
			</label>
			<label><input type="checkbox" name="enableLlmAudit"${draft.enableLlmAudit ? " checked" : ""}> Run a vision audit on flagged pages</label>
			<label>PDF files <input type="file" name="files" accept="application/pdf" multiple required></label>
			<div class="form-row">
				<button type="submit">Create package</button>
				<span id="upload-status" class="muted"></span>
			</div>
		</form>`;

	return `<h2>New package</h2>${createForm}<h2>Packages</h2><div id="packages-table">${renderPackagesTable()}</div>`;
};

const renderPageContent = (page) => {
	const images = (page.images ?? [])
		.map((image) => `<img class="page-image" src="${escapeHtml(image.url)}" alt="">`)
		.join("");

	return `<pre>${escapeHtml(page.text)}</pre>${images}`;
};

const renderQuestion = (question, documents) => {
	const document = documents.find((candidate) => candidate.identifier === question.documentIdentifier);
	const documentName = document?.filename ?? question.documentIdentifier;
	const locationText = question.pageNumber > 0 ? `page ${question.pageNumber}` : "document";
	const options = question.options?.length
		? `<p class="muted">Suggested answers: ${question.options.map((option) => escapeHtml(option)).join(" · ")}</p>`
		: "";

	return `<article class="question">
		<h3>${escapeHtml(question.kind)} — ${escapeHtml(documentName)}, ${escapeHtml(locationText)}</h3>
		<p>${escapeHtml(question.question)}</p>
		${options}
		<details data-key="question-context-${escapeHtml(question.identifier)}"><summary>Context</summary><pre>${escapeHtml(question.context)}</pre></details>
		<form data-question-id="${escapeHtml(question.identifier)}">
			<textarea name="answer" required></textarea>
			<div class="form-row">
				<button type="submit">Answer</button>
				<button type="button" data-action="dismiss-question" data-id="${escapeHtml(question.identifier)}">Dismiss</button>
			</div>
		</form>
	</article>`;
};

const renderAnsweredQuestion = (question, documents) => {
	const document = documents.find((candidate) => candidate.identifier === question.documentIdentifier);
	const documentName = document?.filename ?? question.documentIdentifier;

	return `<details data-key="answered-question-${escapeHtml(question.identifier)}">
		<summary>${escapeHtml(question.question)}</summary>
		<p class="muted">${escapeHtml(documentName)} · ${escapeHtml(question.status)}</p>
		<pre>${escapeHtml(question.answer ?? "")}</pre>
	</details>`;
};

const renderDocumentPages = (document) => {
	const pages = document.pages ?? [];

	const rows = pages.map((page) => {
		const key = `page-${document.identifier}-${page.pageNumber}`;
		const cachedPage = state.pageCache.get(key);
		const flags = page.flags?.length ? page.flags.join(", ") : "";

		return `<tr>
			<td>${page.pageNumber}</td>
			<td>${escapeHtml(page.engine ?? "")}</td>
			<td>${page.characterCount} chars</td>
			<td>${page.imageCount}</td>
			<td>${escapeHtml(flags)}</td>
			<td>
				<details data-key="${escapeHtml(key)}" data-page-doc="${escapeHtml(document.identifier)}" data-page-number="${page.pageNumber}">
					<summary>View</summary>
					<div class="page-content" data-loaded="${cachedPage ? "true" : "false"}">${cachedPage ? renderPageContent(cachedPage) : "Open to load."}</div>
				</details>
			</td>
		</tr>`;
	}).join("");

	return `<details data-key="document-${escapeHtml(document.identifier)}">
		<summary>${escapeHtml(document.filename)} — ${document.pageCount} pages (${escapeHtml(formatStatus(document.ocrStatus))})</summary>
		<table>
			<thead><tr><th>Page</th><th>Engine</th><th>Text</th><th>Images</th><th>Flags</th><th>Content</th></tr></thead>
			<tbody>${rows}</tbody>
		</table>
	</details>`;
};

const renderOutput = (packageIdentifier, filename) => {
	const cacheKey = `${packageIdentifier}:${filename}`;
	const cachedOutput = state.outputCache.get(cacheKey);

	return `<details data-key="output-${escapeHtml(filename)}" data-output="${escapeHtml(filename)}">
		<summary>${escapeHtml(filename)}</summary>
		<div class="output-content" data-loaded="${cachedOutput ? "true" : "false"}">${cachedOutput ? `<pre>${escapeHtml(cachedOutput)}</pre>` : "Open to load."}</div>
	</details>`;
};

const renderDetailView = () => {
	const detail = state.detail;

	if (!detail) return `<p class="muted">Loading package...</p>`;

	const packageState = detail.package;
	const documents = detail.documents ?? [];
	const openQuestions = (detail.questions ?? []).filter((question) => question.status === "open");
	const answeredQuestions = (detail.questions ?? []).filter((question) => question.status !== "open");
	const outputs = detail.outputs ?? [];

	const openQuestionsHtml = openQuestions.length === 0
		? `<p class="success">No open questions.</p>${["questions", "waiting_for_input"].includes(packageState.status) ? `<p>All questions are answered. Click Resume to continue.</p>` : ""}`
		: openQuestions.map((question) => renderQuestion(question, documents)).join("");

	const documentsRows = documents.map((document) => `<tr>
		<td>${escapeHtml(document.filename)}</td>
		<td>${document.pageCount}</td>
		<td>${escapeHtml(formatStatus(document.ocrStatus))}</td>
		<td>${escapeHtml(formatStatus(document.verificationStatus))}</td>
		<td>${escapeHtml(formatStatus(document.writingStatus))}</td>
	</tr>`).join("");

	return `<h2>${escapeHtml(packageState.name)}</h2>
		<p class="muted">Mode: ${escapeHtml(formatMode(packageState.mode))} · Status: ${escapeHtml(formatStatus(packageState.status))} · Cost: ${formatCost(packageState.costUsd)}</p>
		<p>${escapeHtml(packageState.currentStep ?? "")}</p>
		<p>${escapeHtml(progressText(packageState))}</p>
		${packageState.batchIdentifier ? `<p class="muted">Batch: ${escapeHtml(packageState.batchIdentifier)} (${escapeHtml(packageState.batchStatus ?? "")})</p>` : ""}
		${packageState.ocrBatchIdentifier ? `<p class="muted">OCR batch: ${escapeHtml(packageState.ocrBatchIdentifier)} (${escapeHtml(packageState.ocrBatchStatus ?? "")})</p>` : ""}
		${renderPackageActions(packageState)}
		${packageState.error ? `<p class="error">${escapeHtml(packageState.error)}</p>` : ""}

		<h2>Questions</h2>
		${openQuestionsHtml}
		${answeredQuestions.length > 0 ? `<details data-key="answered-questions"><summary>Answered and dismissed questions (${answeredQuestions.length})</summary>${answeredQuestions.map((question) => renderAnsweredQuestion(question, documents)).join("")}</details>` : ""}

		<h2>Documents</h2>
		${documents.length === 0 ? `<p class="muted">No documents.</p>` : `<table>
			<thead><tr><th>File</th><th>Pages</th><th>OCR</th><th>Verification</th><th>Writing</th></tr></thead>
			<tbody>${documentsRows}</tbody>
		</table>`}

		<h2>OCR pages</h2>
		${documents.length === 0 ? `<p class="muted">No OCR pages yet.</p>` : documents.map(renderDocumentPages).join("")}

		<h2>Final documents</h2>
		${outputs.length === 0 ? `<p class="muted">No final documents yet.</p>` : outputs.map((filename) => renderOutput(packageState.identifier, filename)).join("")}

		<h2>Logs</h2>
		<details data-key="logs"><summary>Run log</summary><pre>${escapeHtml(detail.logs ?? "")}</pre></details>`;
};

const renderSettingsView = () => {
	const settingsData = state.settings;

	if (!settingsData) return `<p class="muted">Loading settings...</p>`;

	const settings = settingsData.settings;
	const editingPrompt = state.editingPrompt;
	const promptValues = editingPrompt ?? {
		identifier: "",
		name: "",
		phase: "writing",
		content: "",
		isDefault: false
	};

	const promptRows = state.prompts.map((prompt) => `<tr>
		<td>${escapeHtml(prompt.name)}</td>
		<td>${escapeHtml(prompt.phase)}</td>
		<td>${prompt.isDefault ? "Yes" : "No"}</td>
		<td><div class="actions">
			<button type="button" data-action="edit-prompt" data-id="${escapeHtml(prompt.identifier)}">Edit</button>
			<button type="button" data-action="delete-prompt" data-id="${escapeHtml(prompt.identifier)}">Delete</button>
		</div></td>
	</tr>`).join("");

	return `<h2>Settings</h2>
		<p>OpenRouter API key: ${settingsData.hasApiKey ? `<span class="success">configured</span>` : `<span class="error">missing</span>`}</p>
		<p class="muted">Storage: ${escapeHtml(settingsData.storageDirectory)} · Port: ${settingsData.port}</p>

		<form id="settings-form">
			<label>OCR model <input name="ocrModel" value="${escapeHtml(settings.ocrModel)}" required></label>
			<label>OCR engine
				<select name="ocrEngine">
					<option value="native"${settings.ocrEngine === "native" ? " selected" : ""}>Model native (fallback: Mistral OCR)</option>
					<option value="mistral-ocr"${settings.ocrEngine === "mistral-ocr" ? " selected" : ""}>Mistral OCR only</option>
				</select>
			</label>
			<label>Writing model <input name="writingModel" value="${escapeHtml(settings.writingModel)}" required></label>
			<label>Verification model <input name="verificationModel" value="${escapeHtml(settings.verificationModel)}" required></label>
			<label>OCR concurrency <input name="ocrConcurrency" type="number" min="1" max="16" value="${settings.ocrConcurrency}" required></label>
			<label>Writing concurrency <input name="writingConcurrency" type="number" min="1" max="16" value="${settings.writingConcurrency}" required></label>
			<label>Batch poll interval (seconds) <input name="batchPollIntervalSeconds" type="number" min="5" max="3600" value="${settings.batchPollIntervalSeconds}" required></label>
			<div class="form-row"><button type="submit">Save settings</button></div>
		</form>

		<h2>Prompts</h2>
		<table>
			<thead><tr><th>Name</th><th>Phase</th><th>Default</th><th>Actions</th></tr></thead>
			<tbody>${promptRows}</tbody>
		</table>

		<h2>Prompt editor</h2>
		<form id="prompt-form">
			<input type="hidden" name="promptIdentifier" value="${escapeHtml(promptValues.identifier)}">
			<label>Name <input name="name" value="${escapeHtml(promptValues.name)}" required></label>
			<label>Phase
				<select name="phase">
					<option value="writing"${promptValues.phase === "writing" ? " selected" : ""}>Writing</option>
					<option value="verification"${promptValues.phase === "verification" ? " selected" : ""}>Verification</option>
				</select>
			</label>
			<label>Content <textarea name="content" rows="16" required>${escapeHtml(promptValues.content)}</textarea></label>
			<label><input type="checkbox" name="isDefault"${promptValues.isDefault ? " checked" : ""}> Default for this phase</label>
			<div class="form-row">
				<button type="submit">Save prompt</button>
				<button type="button" data-action="new-prompt">New prompt</button>
			</div>
		</form>`;
};

const render = () => {
	const openKeys = new Set(state.openDetails);
	const preScrollPositions = new Map();

	for (const details of app.querySelectorAll("details[data-key][open]")) {
		openKeys.add(details.dataset.key);
	}

	for (const details of app.querySelectorAll("details[data-key]")) {
		details.querySelectorAll("pre").forEach((pre, index) => {
			preScrollPositions.set(`${details.dataset.key}:${index}`, {
				top: pre.scrollTop,
				left: pre.scrollLeft
			});
		});
	}

	const scrollPosition = window.scrollY;
	const route = parseRoute();

	if (route.view === "packages") captureCreateDraft();

	let view;

	if (route.view === "detail") view = renderDetailView();
	else if (route.view === "settings") view = renderSettingsView();
	else view = renderPackagesView();

	app.innerHTML = `${state.message ? `<p class="message">${escapeHtml(state.message)}</p>` : ""}${view}`;

	if (route.view === "packages") restoreCreateDraft();

	for (const details of app.querySelectorAll("details[data-key]")) {
		if (openKeys.has(details.dataset.key)) details.open = true;
	}

	for (const details of app.querySelectorAll("details[data-key]")) {
		details.querySelectorAll("pre").forEach((pre, index) => {
			const saved = preScrollPositions.get(`${details.dataset.key}:${index}`);

			if (saved) {
				pre.scrollTop = saved.top;
				pre.scrollLeft = saved.left;
			}
		});
	}

	state.openDetails = new Set(
		[...app.querySelectorAll("details[data-key][open]")].map((details) => details.dataset.key)
	);

	window.scrollTo(0, scrollPosition);
	requestAnimationFrame(() => window.scrollTo(0, scrollPosition));
};

const isEditing = () => {
	const activeElement = document.activeElement;
	return activeElement instanceof HTMLInputElement
		|| activeElement instanceof HTMLTextAreaElement
		|| activeElement instanceof HTMLSelectElement;
};

const updateLogs = (logs) => {
	const logsContainer = app.querySelector('details[data-key="logs"] pre');
	if (!logsContainer || logsContainer.textContent === logs) return;

	const scrollTop = logsContainer.scrollTop;
	logsContainer.textContent = logs;
	logsContainer.scrollTop = scrollTop;
};

const refreshCurrentView = async (force = false) => {
	if (state.busy || state.refreshing) return;
	if (!force && isEditing()) return;

	state.refreshing = true;
	const route = parseRoute();
	let renderNeeded = false;

	try {
		if (route.view === "packages") {
			const [packages, prompts] = await Promise.all([
				api("/api/packages"),
				api("/api/prompts")
			]);

			const signature = JSON.stringify({ packages, prompts });
			state.packages = packages;
			state.prompts = prompts;

			if (force || signature !== state.packagesSignature) {
				state.packagesSignature = signature;
				renderNeeded = true;
			}
		} else if (route.view === "detail") {
			const [detail, logs] = await Promise.all([
				api(`/api/packages/${encodeURIComponent(route.identifier)}`),
				api(`/api/packages/${encodeURIComponent(route.identifier)}/logs`)
			]);

			const signature = JSON.stringify(detail);
			state.detail = { ...detail, logs };

			if (force || signature !== state.detailSignature) {
				state.detailSignature = signature;
				renderNeeded = true;
			} else {
				updateLogs(logs);
			}
		} else {
			const [settings, prompts] = await Promise.all([
				api("/api/settings"),
				api("/api/prompts")
			]);

			const signature = JSON.stringify({ settings, prompts });
			state.settings = settings;
			state.prompts = prompts;

			if (force || signature !== state.settingsSignature) {
				state.settingsSignature = signature;
				renderNeeded = true;
			}
		}
	} catch (error) {
		if (state.message !== error.message) {
			state.message = error.message;
			renderNeeded = true;
		}
	} finally {
		state.refreshing = false;

		if (state.busy || !renderNeeded) return;

		const packagesTable = document.querySelector("#packages-table");

		if (!force && route.view === "packages" && packagesTable) {
			packagesTable.innerHTML = renderPackagesTable();
			return;
		}

		render();
	}
};

const handleCreatePackage = async (form) => {
	const formData = new FormData(form);
	const filesInput = form.elements.files;
	const files = filesInput && filesInput.files.length > 0 ? filesInput.files : state.createDraft.files;

	if (!files || files.length === 0) {
		state.message = "Select at least one PDF.";
		render();
		return;
	}

	state.busy = true;
	const submitButton = form.querySelector("button[type=submit]");
	if (submitButton) submitButton.disabled = true;

	try {
		const createdPackage = await postJson("/api/packages", {
			name: formData.get("name"),
			mode: formData.get("mode"),
			promptIdentifier: formData.get("promptIdentifier"),
			enableLlmAudit: formData.get("enableLlmAudit") === "on"
		});

		for (let index = 0; index < files.length; index++) {
			const status = document.querySelector("#upload-status");
			if (status) status.textContent = `Uploading ${index + 1}/${files.length}: ${files[index].name}`;

			const response = await fetch(`/api/packages/${encodeURIComponent(createdPackage.identifier)}/documents`, {
				method: "POST",
				headers: {
					"Content-Type": "application/pdf",
					"X-Filename": encodeURIComponent(files[index].name)
				},
				body: files[index]
			});

			if (!response.ok) {
				const body = await response.json().catch(() => null);
				throw new Error(body?.error ?? `Upload failed for ${files[index].name}.`);
			}
		}

		resetCreateDraft();
		state.message = "";
		location.hash = `#/packages/${encodeURIComponent(createdPackage.identifier)}`;
	} catch (error) {
		state.message = error.message;
	} finally {
		state.busy = false;
		if (submitButton) submitButton.disabled = false;
		await refreshCurrentView(true);
	}
};

const handleAnswerQuestion = async (form) => {
	const route = parseRoute();
	if (route.view !== "detail") return;

	const formData = new FormData(form);
	const answer = String(formData.get("answer") ?? "");

	await postJson(`/api/packages/${encodeURIComponent(route.identifier)}/questions/${encodeURIComponent(form.dataset.questionId)}/answer`, {
		answer
	});

	state.message = "Answer saved.";
	await refreshCurrentView(true);
};

const handleSettingsSubmit = async (form) => {
	const formData = new FormData(form);

	await putJson("/api/settings", {
		ocrModel: formData.get("ocrModel"),
		ocrEngine: formData.get("ocrEngine"),
		writingModel: formData.get("writingModel"),
		verificationModel: formData.get("verificationModel"),
		ocrConcurrency: Number(formData.get("ocrConcurrency")),
		writingConcurrency: Number(formData.get("writingConcurrency")),
		batchPollIntervalSeconds: Number(formData.get("batchPollIntervalSeconds"))
	});

	state.message = "Settings saved.";
	await refreshCurrentView(true);
};

const handlePromptSubmit = async (form) => {
	const formData = new FormData(form);
	const promptIdentifier = String(formData.get("promptIdentifier") ?? "");

	const body = {
		name: formData.get("name"),
		phase: formData.get("phase"),
		content: formData.get("content"),
		isDefault: formData.get("isDefault") === "on"
	};

	if (promptIdentifier.length > 0) {
		await putJson(`/api/prompts/${encodeURIComponent(promptIdentifier)}`, body);
	} else {
		await postJson("/api/prompts", body);
	}

	state.editingPrompt = null;
	state.message = "Prompt saved.";
	await refreshCurrentView(true);
};

app.addEventListener("change", (event) => {
	const target = event.target;
	if (target instanceof Element && target.closest("#create-package")) captureCreateDraft();
});

app.addEventListener("input", (event) => {
	const target = event.target;
	if (target instanceof Element && target.closest("#create-package")) captureCreateDraft();
});

app.addEventListener("submit", (event) => {
	const form = event.target;
	if (!(form instanceof HTMLFormElement)) return;

	event.preventDefault();

	const submit = async () => {
		try {
			if (form.id === "create-package") await handleCreatePackage(form);
			else if (form.dataset.questionId) await handleAnswerQuestion(form);
			else if (form.id === "settings-form") await handleSettingsSubmit(form);
			else if (form.id === "prompt-form") await handlePromptSubmit(form);
		} catch (error) {
			state.message = error.message;
			render();
		}
	};

	void submit();
});

app.addEventListener("click", (event) => {
	const button = event.target.closest("button[data-action]");
	if (!button) return;

	const action = button.dataset.action;
	const identifier = button.dataset.id;
	const route = parseRoute();

	const run = async () => {
		try {
			if (action === "start" || action === "resume" || action === "pause" || action === "cancel") {
				await api(`/api/packages/${encodeURIComponent(identifier)}/${action}`, { method: "POST" });
				state.message = action === "start" ? "Job started." : action === "resume" ? "Job resumed." : action === "pause" ? "Pause requested." : "Cancel requested.";
			} else if (action === "delete-package") {
				if (!confirm("Delete this package and all of its files?")) return;
				await api(`/api/packages/${encodeURIComponent(identifier)}`, { method: "DELETE" });
				state.message = "Package deleted.";

				if (route.view === "detail") {
					location.hash = "#/packages";
					return;
				}
			} else if (action === "dismiss-question") {
				if (route.view !== "detail") return;
				await postJson(`/api/packages/${encodeURIComponent(route.identifier)}/questions/${encodeURIComponent(identifier)}/answer`, {
					answer: "",
					dismissed: true
				});
				state.message = "Question dismissed.";
			} else if (action === "edit-prompt") {
				state.editingPrompt = state.prompts.find((prompt) => prompt.identifier === identifier) ?? null;
				render();
				document.querySelector("#prompt-form")?.scrollIntoView();
				return;
			} else if (action === "delete-prompt") {
				if (!confirm("Delete this prompt?")) return;
				await api(`/api/prompts/${encodeURIComponent(identifier)}`, { method: "DELETE" });
				state.editingPrompt = null;
				state.message = "Prompt deleted.";
			} else if (action === "new-prompt") {
				state.editingPrompt = null;
				render();
				document.querySelector("#prompt-form")?.scrollIntoView();
				return;
			}

			await refreshCurrentView(true);
		} catch (error) {
			state.message = error.message;
			render();
		}
	};

	void run();
});

app.addEventListener("toggle", (event) => {
	const details = event.target;
	if (!(details instanceof HTMLDetailsElement)) return;

	if (details.dataset.key) {
		if (details.open) state.openDetails.add(details.dataset.key);
		else state.openDetails.delete(details.dataset.key);
	}

	if (!details.open) return;

	const route = parseRoute();
	if (route.view !== "detail") return;

	const load = async () => {
		const pageContainer = details.dataset.pageDoc ? details.querySelector(".page-content") : null;

		if (pageContainer && pageContainer.dataset.loaded !== "true") {
			const documentIdentifier = details.dataset.pageDoc;
			const pageNumber = Number(details.dataset.pageNumber);

			try {
				const page = await api(`/api/packages/${encodeURIComponent(route.identifier)}/documents/${encodeURIComponent(documentIdentifier)}/pages/${pageNumber}`);
				const key = `page-${documentIdentifier}-${pageNumber}`;
				state.pageCache.set(key, page);
				pageContainer.innerHTML = renderPageContent(page);
				pageContainer.dataset.loaded = "true";
			} catch (error) {
				pageContainer.textContent = error.message;
			}
		}

		const outputContainer = details.dataset.output ? details.querySelector(".output-content") : null;

		if (outputContainer && outputContainer.dataset.loaded !== "true") {
			const filename = details.dataset.output;

			try {
				const output = await api(`/api/packages/${encodeURIComponent(route.identifier)}/output/${encodeURIComponent(filename)}`);
				state.outputCache.set(`${route.identifier}:${filename}`, output);
				outputContainer.innerHTML = `<pre>${escapeHtml(output)}</pre>`;
				outputContainer.dataset.loaded = "true";
			} catch (error) {
				outputContainer.textContent = error.message;
			}
		}
	};

	void load();
}, true);

window.addEventListener("hashchange", () => {
	state.message = "";
	state.openDetails.clear();
	state.packagesSignature = null;
	state.detailSignature = null;
	state.settingsSignature = null;
	void refreshCurrentView(true);
});

void refreshCurrentView(true);
setInterval(() => {
	void refreshCurrentView(false);
}, 2500);
