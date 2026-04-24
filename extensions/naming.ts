import { completeSimple, type UserMessage } from "@mariozechner/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
} from "@mariozechner/pi-coding-agent";

export const WINDOW_WORD_MIN = 3;
export const WINDOW_WORD_MAX = 4;
export const SESSION_WORD_MIN = 8;
export const SESSION_WORD_MAX = 12;
export const SESSION_CHAR_MAX = 96;
export const REQUEST_TIMEOUT_MS = 30_000;
export const NAMING_SOURCE_CHAR_MAX = 4000;
export const WINDOW_NAME_ENTRY_TYPE = "pi-tmux-window-name/window";

export type NamingSource = "user_message" | "conversation";

export type GeneratedNames = {
	windowName: string;
	sessionName: string;
};

export type RenameFailureReason =
	| "missing_prompt"
	| "missing_model"
	| "missing_auth"
	| "request_failed"
	| "invalid_output"
	| "skipped"
	| "stale_session";

export type GenerateNamesResult =
	| { ok: true; names: GeneratedNames }
	| {
			ok: false;
			reason: Exclude<RenameFailureReason, "skipped" | "stale_session">;
	  };

export type RenameResult =
	| GenerateNamesResult
	| { ok: false; reason: "skipped" | "stale_session" };

export const WINDOW_AND_SESSION_PROMPT = `You generate names for coding sessions.

Return exactly two lines:
WINDOW: <3-4 words>
SESSION: <8-12 words>

Rules:
- Keep both names specific to the user's task.
- Use plain letters and numbers only.
- Use spaces between words. No punctuation.
- Use sentence case (capitalize only the first word unless a word is already mixed-case or all caps).
- No quotes, markdown, emojis, labels beyond WINDOW:/SESSION:, or explanations.
- The session name should be descriptive enough for quickly scanning a session list.

Examples:
WINDOW: Fix OAuth callback logic
SESSION: Implement OAuth callback validation and retry flow in auth service`;

export function normalizeWords(value: string): string[] {
	return value
		.replace(/[\n\r\t]+/g, " ")
		.replace(/["'`“”‘’]/g, " ")
		.replace(/[^A-Za-z0-9\s-]/g, " ")
		.replace(/[-_]+/g, " ")
		.split(/\s+/)
		.map((word) => word.trim())
		.filter(Boolean);
}

export function compactWindowName(
	value: string,
	minWords = WINDOW_WORD_MIN,
): string | undefined {
	const words = normalizeWords(value).slice(0, WINDOW_WORD_MAX);
	if (words.length < minWords) return undefined;

	const name = words.join(" ").trim();
	return name || undefined;
}

export function compactSessionName(
	value: string,
	minWords = SESSION_WORD_MIN,
): string | undefined {
	const words = normalizeWords(value).slice(0, SESSION_WORD_MAX);
	if (words.length < minWords) return undefined;

	while (words.length > minWords && words.join(" ").length > SESSION_CHAR_MAX) {
		words.pop();
	}

	const name = words.join(" ").trim();
	if (!name) return undefined;
	if (name.length <= SESSION_CHAR_MAX) return name;
	return name.slice(0, SESSION_CHAR_MAX).trim() || undefined;
}

export function cleanGeneratedValue(value: string): string {
	return value.replace(/^[\s"'`]+|[\s"'`]+$/g, "").trim();
}

export function parseGeneratedNames(value: string): {
	window?: string;
	session?: string;
} {
	const lines = value
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);

	let windowName: string | undefined;
	let sessionName: string | undefined;

	for (const line of lines) {
		if (!windowName) {
			const windowMatch = line.match(/window\s*:\s*(.*?)(?=\bsession\s*:|$)/i);
			if (windowMatch?.[1]) {
				windowName = cleanGeneratedValue(windowMatch[1]);
			}
		}

		if (!sessionName) {
			const sessionMatch = line.match(/session\s*:\s*(.*)$/i);
			if (sessionMatch?.[1]) {
				sessionName = cleanGeneratedValue(sessionMatch[1]);
			}
		}

		if (windowName && sessionName) {
			break;
		}
	}

	return { window: windowName, session: sessionName };
}

export function getStoredWindowName(entries: SessionEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry.type !== "custom") continue;
		if (entry.customType !== WINDOW_NAME_ENTRY_TYPE) continue;
		if (!entry.data || typeof entry.data !== "object") continue;

		const candidate = (entry.data as Record<string, unknown>).windowName;
		if (typeof candidate !== "string") continue;

		const normalized = compactWindowName(candidate, 1);
		if (normalized) return normalized;
	}

	return undefined;
}

export function extractTextFromMessageContent(content: unknown): string {
	if (typeof content === "string") {
		return content.trim();
	}

	if (!Array.isArray(content)) {
		return "";
	}

	return content
		.filter(
			(part): part is { type: "text"; text: string } =>
				!!part &&
				typeof part === "object" &&
				"type" in part &&
				part.type === "text" &&
				"text" in part,
		)
		.map((part) => part.text.trim())
		.filter(Boolean)
		.join("\n")
		.trim();
}

export function getFirstUserPrompt(entries: SessionEntry[]): string | undefined {
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		if (entry.message.role !== "user") continue;

		const text = extractTextFromMessageContent(entry.message.content);
		if (text) return text;
	}

	return undefined;
}

export function buildConversationNamingSource(
	entries: SessionEntry[],
): string | undefined {
	const messages: string[] = [];

	for (const entry of entries) {
		if (entry.type !== "message") continue;

		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;

		const text = extractTextFromMessageContent(entry.message.content);
		if (!text) continue;

		messages.push(`<${role}>\n${text}\n</${role}>`);
	}

	const conversation = messages.join("\n\n").trim();
	return conversation || undefined;
}

export function formatNamingPrompt(seed: string, source: NamingSource): string {
	const tag = source === "conversation" ? "conversation" : "user_message";
	const content = seed.trim().slice(0, NAMING_SOURCE_CHAR_MAX);

	return `<${tag}>\n${content}\n</${tag}>\n\nRespond now using exactly this format:\nWINDOW: 3-4 words\nSESSION: 8-12 words`;
}

export async function generateNames(
	prompt: string,
	source: NamingSource,
	ctx: ExtensionContext,
): Promise<GenerateNamesResult> {
	const seed = prompt.trim();
	if (!seed) {
		return { ok: false, reason: "missing_prompt" };
	}

	if (!ctx.model) {
		return { ok: false, reason: "missing_model" };
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	if (!auth.ok) {
		return { ok: false, reason: "missing_auth" };
	}

	const message: UserMessage = {
		role: "user",
		content: [{ type: "text", text: formatNamingPrompt(seed, source) }],
		timestamp: Date.now(),
	};

	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

	let response;
	try {
		response = await completeSimple(
			ctx.model,
			{
				systemPrompt: WINDOW_AND_SESSION_PROMPT,
				messages: [message],
			},
			{
				apiKey: auth.apiKey,
				headers: auth.headers,
				maxTokens: 96,
				signal: controller.signal,
			},
		);
	} catch {
		return { ok: false, reason: "request_failed" };
	} finally {
		clearTimeout(timeoutId);
	}

	const generated = response.content
		.filter(
			(part): part is { type: "text"; text: string } => part.type === "text",
		)
		.map((part) => part.text)
		.join("\n");

	const parsed = parseGeneratedNames(generated);
	const windowName = compactWindowName(parsed.window ?? "");
	const sessionName = compactSessionName(parsed.session ?? "");

	if (!windowName || !sessionName) {
		return { ok: false, reason: "invalid_output" };
	}

	return { ok: true, names: { windowName, sessionName } };
}

export function describeRenameFailure(reason: RenameFailureReason): string {
	switch (reason) {
		case "missing_prompt":
			return "No user or assistant text found in the current branch.";
		case "missing_model":
			return "No active model is selected for generating a session name.";
		case "missing_auth":
			return "No request auth is available for the active model.";
		case "request_failed":
			return "Session rename request failed.";
		case "invalid_output":
			return "The model returned an invalid session name format.";
		case "stale_session":
			return "Session changed before rename completed.";
		case "skipped":
			return "Session rename was skipped.";
	}
}
