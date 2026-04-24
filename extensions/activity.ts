import path from "node:path";

export const WINDOW_TITLE_CONFIG_ENTRY_TYPE = "pi-window-title/config";

export type WindowTitleConfig = {
	icon: string;
	template: string;
	generationEnabled: boolean;
	readyLabel: string;
	activeLabel: string;
};

export const DEFAULT_WINDOW_TITLE_CONFIG: WindowTitleConfig = {
	icon: "π",
	template: "{icon} {body} ({cwd})",
	generationEnabled: true,
	readyLabel: "Ready",
	activeLabel: "...",
};

export type DisplayTitleState = {
	title?: string;
	isActive: boolean;
	cwd?: string;
	config?: Partial<WindowTitleConfig>;
};

export function getDefaultCwdBase(cwd = process.cwd()): string {
	const resolved = path.resolve(cwd);
	const base = path.basename(resolved);
	return base || resolved;
}

export function normalizeTitleConfig(
	config?: Partial<WindowTitleConfig>,
): WindowTitleConfig {
	return {
		icon: config?.icon?.trim() || DEFAULT_WINDOW_TITLE_CONFIG.icon,
		template:
			config?.template?.trim() || DEFAULT_WINDOW_TITLE_CONFIG.template,
		generationEnabled:
			config?.generationEnabled ?? DEFAULT_WINDOW_TITLE_CONFIG.generationEnabled,
		readyLabel:
			config?.readyLabel?.trim() || DEFAULT_WINDOW_TITLE_CONFIG.readyLabel,
		activeLabel:
			config?.activeLabel?.trim() || DEFAULT_WINDOW_TITLE_CONFIG.activeLabel,
	};
}

function collapseWhitespace(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

export function buildWindowTitle(state: DisplayTitleState): string {
	const config = normalizeTitleConfig(state.config);
	const body = state.isActive
		? config.activeLabel
		: state.title?.trim() || config.readyLabel;
	const cwd = state.cwd?.trim() || getDefaultCwdBase();

	const rendered = config.template
		.replaceAll("{icon}", config.icon)
		.replaceAll("{body}", body)
		.replaceAll("{title}", state.title?.trim() || "")
		.replaceAll("{ready}", config.readyLabel)
		.replaceAll("{active}", config.activeLabel)
		.replaceAll("{cwd}", cwd);

	return collapseWhitespace(rendered);
}

export function parseTitleConfigCommand(
	args: string,
):
	| { action: "show" }
	| { action: "reset" }
	| { action: "template"; value: string }
	| { action: "icon"; value: string }
	| { action: "generation"; value: boolean }
	| { action: "invalid"; reason: string } {
	const input = args.trim();
	if (!input || input === "show") return { action: "show" };
	if (input === "reset") return { action: "reset" };

	const generationMatch = input.match(/^generation\s+(on|off)$/i);
	if (generationMatch) {
		return {
			action: "generation",
			value: generationMatch[1].toLowerCase() === "on",
		};
	}

	const templateMatch = input.match(/^template\s+([\s\S]+)$/i);
	if (templateMatch) {
		return { action: "template", value: templateMatch[1].trim() };
	}

	const iconMatch = input.match(/^icon\s+([\s\S]+)$/i);
	if (iconMatch) {
		return { action: "icon", value: iconMatch[1].trim() };
	}

	return {
		action: "invalid",
		reason:
			"Usage: /title-config [show|reset|generation on|generation off|template <value>|icon <value>]",
	};
}
