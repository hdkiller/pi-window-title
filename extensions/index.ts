import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionEntry,
} from "@mariozechner/pi-coding-agent";

import {
	buildWindowTitle,
	DEFAULT_WINDOW_TITLE_CONFIG,
	getDefaultCwdBase,
	normalizeTitleConfig,
	parseTitleConfigCommand,
	type WindowTitleConfig,
	WINDOW_TITLE_CONFIG_ENTRY_TYPE,
} from "./activity.ts";
import { isTmuxWindowNameExtensionDisabled } from "./disable.ts";
import {
	buildConversationNamingSource,
	compactWindowName,
	describeRenameFailure,
	getFirstUserPrompt,
	getStoredWindowName,
	WINDOW_NAME_ENTRY_TYPE,
	generateNames,
	type GeneratedNames,
	type NamingSource,
	type RenameResult,
} from "./naming.ts";
import {
	buildRenameWindowArgs,
	resolveTmuxWindowTarget,
} from "./tmux-window-target.ts";

function getStoredTitleConfig(entries: SessionEntry[]): Partial<WindowTitleConfig> | undefined {
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry.type !== "custom") continue;
		if (entry.customType !== WINDOW_TITLE_CONFIG_ENTRY_TYPE) continue;
		if (!entry.data || typeof entry.data !== "object") continue;

		const data = entry.data as Record<string, unknown>;
		const config: Partial<WindowTitleConfig> = {};
		if (typeof data.icon === "string") config.icon = data.icon;
		if (typeof data.template === "string") config.template = data.template;
		if (typeof data.readyLabel === "string") config.readyLabel = data.readyLabel;
		if (typeof data.activeLabel === "string") config.activeLabel = data.activeLabel;
		if (typeof data.generationEnabled === "boolean") {
			config.generationEnabled = data.generationEnabled;
		}
		return config;
	}

	return undefined;
}

async function renameCurrentTmuxWindow(
	pi: ExtensionAPI,
	name: string,
	targetWindow?: string,
): Promise<boolean> {
	if (!process.env.TMUX) return false;

	try {
		const result = await pi.exec(
			"tmux",
			buildRenameWindowArgs(name, targetWindow),
		);
		return result.code === 0;
	} catch {
		return false;
	}
}

function notify(
	ctx: ExtensionContext | ExtensionCommandContext,
	message: string,
	level: "info" | "error",
) {
	if (!ctx.hasUI) return;
	ctx.ui.notify(message, level);
}

export default function windowTitleExtension(pi: ExtensionAPI) {
	if (isTmuxWindowNameExtensionDisabled()) {
		return;
	}

	let hasNameForSession = false;
	let hasAttemptedNameForSession = false;
	let renameInFlight: Promise<RenameResult> | null = null;
	let sessionEpoch = 0;
	let tmuxWindowTarget: string | undefined;
	let tmuxWindowTargetInFlight: Promise<string | undefined> | null = null;
	let baseWindowName: string | undefined;
	let titleConfig = normalizeTitleConfig(DEFAULT_WINDOW_TITLE_CONFIG);
	let cwdBase = getDefaultCwdBase();

	// --- Dashboard/TUI Settings Integration ---
	const eventBus = pi.events;
	const registerSettings = () => {
		if (!eventBus?.emit) return;
		eventBus.emit("pi-extension-settings:register", {
			extension: "window-title",
			nodes: {
				generationEnabled: {
					_tag: "boolean",
					label: "Auto-generate titles",
					description: "Automatically generate window and session names using AI.",
					default: DEFAULT_WINDOW_TITLE_CONFIG.generationEnabled,
				},
				template: {
					_tag: "text",
					label: "Title Template",
					description: "Template for the tmux window title. Tokens: {icon}, {body}, {cwd}, {title}, {ready}, {active}.",
					default: DEFAULT_WINDOW_TITLE_CONFIG.template,
				},
				icon: {
					_tag: "text",
					label: "Icon",
					description: "Icon prefix for the window title.",
					default: DEFAULT_WINDOW_TITLE_CONFIG.icon,
				},
				readyLabel: {
					_tag: "text",
					label: "Ready Label",
					description: "Label shown when the agent is idle.",
					default: DEFAULT_WINDOW_TITLE_CONFIG.readyLabel,
				},
				activeLabel: {
					_tag: "text",
					label: "Active Label",
					description: "Label shown when the agent is working.",
					default: DEFAULT_WINDOW_TITLE_CONFIG.activeLabel,
				},
			},
		});
	};

	if (eventBus?.on && eventBus?.emit) {
		// Listen for the ready event from settings manager
		eventBus.on("pi-extension-settings:ready", () => {
			registerSettings();
		});

		// Load initial settings (bridge helper)
		const probe: any = { id: "window-title" };
		eventBus.emit("extension:settings:get", probe);
		if (probe.values) {
			titleConfig = normalizeTitleConfig({ ...titleConfig, ...probe.values });
		}

		// Listen for changes from either manager
		const handleSettingsChange = (newValues: any) => {
			titleConfig = normalizeTitleConfig({ ...titleConfig, ...newValues });
			void applyRenderedWindowTitle(false);
		};

		eventBus.on("extension:settings:changed:window-title", handleSettingsChange);
		eventBus.on("pi-extension-settings:window-title:changed", () => {
			const p: any = { id: "window-title" };
			eventBus.emit("extension:settings:get", p);
			if (p.values) handleSettingsChange(p.values);
		});

		// Register immediately if manager is already active
		registerSettings();
	}

	const renderWindowTitle = (isActive: boolean) =>
		buildWindowTitle({
			title: baseWindowName,
			isActive,
			cwd: cwdBase,
			config: titleConfig,
		});

	const applyRenderedWindowTitle = async (isActive: boolean) => {
		const targetWindow = await captureTmuxWindowTarget();
		await renameCurrentTmuxWindow(pi, renderWindowTitle(isActive), targetWindow);
	};

	const resetSessionState = () => {
		sessionEpoch += 1;
		hasNameForSession = false;
		hasAttemptedNameForSession = false;
		renameInFlight = null;
		tmuxWindowTarget = undefined;
		tmuxWindowTargetInFlight = null;
		baseWindowName = undefined;
		titleConfig = normalizeTitleConfig(DEFAULT_WINDOW_TITLE_CONFIG);
		cwdBase = getDefaultCwdBase();
	};

	const captureTmuxWindowTarget = async (): Promise<string | undefined> => {
		if (tmuxWindowTarget) return tmuxWindowTarget;
		if (tmuxWindowTargetInFlight) return tmuxWindowTargetInFlight;

		const work = resolveTmuxWindowTarget((command, args) =>
			pi.exec(command, args),
		)
			.then((target) => {
				tmuxWindowTarget = target;
				return target;
			})
			.finally(() => {
				if (tmuxWindowTargetInFlight === work) {
					tmuxWindowTargetInFlight = null;
				}
			});

		tmuxWindowTargetInFlight = work;
		return work;
	};

	const persistConfig = async () => {
		await pi.appendEntry(WINDOW_TITLE_CONFIG_ENTRY_TYPE, titleConfig);
	};

	const persistNames = async (names: GeneratedNames) => {
		pi.setSessionName(names.sessionName);
		pi.appendEntry(WINDOW_NAME_ENTRY_TYPE, { windowName: names.windowName });
		baseWindowName = names.windowName;
		await applyRenderedWindowTitle(false);
		hasNameForSession = true;
		hasAttemptedNameForSession = true;
	};

	const runRename = async (
		prompt: string | undefined,
		source: NamingSource,
		ctx: ExtensionContext,
		options?: { force?: boolean },
	): Promise<RenameResult> => {
		const force = options?.force ?? false;

		if (!titleConfig.generationEnabled) {
			return { ok: false, reason: "skipped" };
		}

		if (
			!force &&
			(hasNameForSession || hasAttemptedNameForSession || renameInFlight)
		) {
			return { ok: false, reason: "skipped" };
		}

		const seed = prompt?.trim();
		if (!seed) {
			return { ok: false, reason: "missing_prompt" };
		}

		if (!force) {
			hasAttemptedNameForSession = true;
		}

		const currentEpoch = sessionEpoch;
		const work = (async (): Promise<RenameResult> => {
			const result = await generateNames(seed, source, ctx);
			if (!result.ok) {
				return result;
			}

			if (currentEpoch !== sessionEpoch) {
				return { ok: false, reason: "stale_session" };
			}

			await persistNames(result.names);
			return { ok: true, names: result.names };
		})();

		const inFlight = work.finally(() => {
			if (renameInFlight === inFlight) {
				renameInFlight = null;
			}
		});

		renameInFlight = inFlight;
		return inFlight;
	};

	const applyAutoName = async (
		seedPrompt: string | undefined,
		ctx: ExtensionContext,
	): Promise<void> => {
		const existing = pi.getSessionName();
		if (existing) {
			const restoredWindow =
				getStoredWindowName(ctx.sessionManager.getBranch()) ??
				compactWindowName(existing, 1) ??
				existing;
			baseWindowName = restoredWindow;
			await applyRenderedWindowTitle(false);
			hasNameForSession = true;
			hasAttemptedNameForSession = true;
			return;
		}

		if (!titleConfig.generationEnabled) {
			baseWindowName = undefined;
			await applyRenderedWindowTitle(false);
			return;
		}

		await runRename(seedPrompt, "user_message", ctx);
		if (!hasNameForSession && !baseWindowName) {
			await applyRenderedWindowTitle(false);
		}
	};

	const restoreExistingSessionState = async (ctx: ExtensionContext) => {
		const branch = ctx.sessionManager.getBranch();
		titleConfig = normalizeTitleConfig(getStoredTitleConfig(branch));
		cwdBase = getDefaultCwdBase();

		const existing = pi.getSessionName();
		if (!existing) {
			await applyRenderedWindowTitle(false);
			return;
		}

		const storedWindow = getStoredWindowName(branch);
		const windowName = storedWindow ?? compactWindowName(existing, 1) ?? existing;
		baseWindowName = windowName;
		await applyRenderedWindowTitle(false);
		hasNameForSession = true;
		hasAttemptedNameForSession = true;
	};

	const renameFromBranch = async (
		args: string,
		ctx: ExtensionCommandContext,
	) => {
		const explicitName = compactWindowName(args, 1);

		await ctx.waitForIdle();

		if (renameInFlight) {
			await renameInFlight;
		}

		if (explicitName) {
			const existingSessionName = pi.getSessionName();
			const sessionName = existingSessionName ?? explicitName;

			await pi.setSessionName(sessionName);
			await pi.appendEntry(WINDOW_NAME_ENTRY_TYPE, {
				windowName: explicitName,
			});
			baseWindowName = explicitName;
			await applyRenderedWindowTitle(false);
			hasNameForSession = true;
			hasAttemptedNameForSession = true;
			notify(ctx, `Renamed window: ${explicitName}`, "info");
			return;
		}

		if (!titleConfig.generationEnabled) {
			baseWindowName = undefined;
			await applyRenderedWindowTitle(false);
			notify(ctx, "Title generation is disabled. Use /rename <title> or /title-config generation on.", "error");
			return;
		}

		const conversation = buildConversationNamingSource(
			ctx.sessionManager.getBranch(),
		);
		const result = await runRename(conversation, "conversation", ctx, {
			force: true,
		});

		if (!result.ok) {
			notify(ctx, describeRenameFailure(result.reason), "error");
			return;
		}

		notify(ctx, `Renamed session: ${result.names.sessionName}`, "info");
	};

	const configureTitle = async (
		args: string,
		ctx: ExtensionCommandContext,
	) => {
		const command = parseTitleConfigCommand(args);
		if (command.action === "invalid") {
			notify(ctx, command.reason, "error");
			return;
		}

		if (command.action === "show") {
			notify(
				ctx,
				`title-config: template="${titleConfig.template}", icon="${titleConfig.icon}", generation=${titleConfig.generationEnabled ? "on" : "off"}`,
				"info",
			);
			return;
		}

		if (command.action === "reset") {
			titleConfig = normalizeTitleConfig(DEFAULT_WINDOW_TITLE_CONFIG);
			await persistConfig();
			await applyRenderedWindowTitle(false);
			notify(ctx, "Reset title config to defaults.", "info");
			return;
		}

		if (command.action === "template") {
			titleConfig = normalizeTitleConfig({ ...titleConfig, template: command.value });
			await persistConfig();
			await applyRenderedWindowTitle(false);
			notify(ctx, `Updated title template: ${titleConfig.template}`, "info");
			return;
		}

		if (command.action === "icon") {
			titleConfig = normalizeTitleConfig({ ...titleConfig, icon: command.value });
			await persistConfig();
			await applyRenderedWindowTitle(false);
			notify(ctx, `Updated title icon: ${titleConfig.icon}`, "info");
			return;
		}

		titleConfig = normalizeTitleConfig({
			...titleConfig,
			generationEnabled: command.value,
		});
		await persistConfig();
		if (!command.value) {
			baseWindowName = undefined;
		}
		await applyRenderedWindowTitle(false);
		notify(
			ctx,
			`Title generation ${command.value ? "enabled" : "disabled"}.`,
			"info",
		);
	};

	pi.registerCommand("rename", {
		description:
			"Rename the current session from user and assistant messages in this branch",
		handler: renameFromBranch,
	});

	pi.registerCommand("title-config", {
		description:
			"Show or update title rendering settings: show, reset, generation on|off, template <value>, icon <value>",
		handler: configureTitle,
	});

	pi.on("session_start", async (_event, ctx) => {
		resetSessionState();
		await restoreExistingSessionState(ctx);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		cwdBase = getDefaultCwdBase();
		const firstPrompt =
			getFirstUserPrompt(ctx.sessionManager.getBranch()) ?? event.prompt;

		if (ctx.hasUI) {
			void applyAutoName(firstPrompt, ctx);
			return;
		}

		await applyAutoName(firstPrompt, ctx);
	});

	pi.on("agent_start", async () => {
		await applyRenderedWindowTitle(true);
	});

	pi.on("agent_end", async () => {
		await applyRenderedWindowTitle(false);
	});

	pi.on("session_shutdown", async () => {
		await applyRenderedWindowTitle(false);
	});
}
