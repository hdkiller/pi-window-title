import assert from "node:assert/strict";
import test from "node:test";

import {
	DISABLE_ENV_VAR,
	isTmuxWindowNameExtensionDisabled,
} from "../extensions/disable.ts";
import tmuxWindowNameExtension from "../extensions/index.ts";
import {
	WINDOW_TITLE_CONFIG_ENTRY_TYPE,
	parseTitleConfigCommand,
} from "../extensions/activity.ts";
import {
	buildRenameWindowArgs,
	resolveTmuxWindowTarget,
} from "../extensions/tmux-window-target.ts";

type RenameHarness = {
	run: (args: string) => Promise<void>;
	runTitleConfig: (args: string) => Promise<void>;
	execCalls: Array<{ command: string; args: string[] }>;
	notifications: Array<{ message: string; level: string }>;
	setSessionNameCalls: string[];
	appendEntryCalls: Array<[string, unknown]>;
	commands: string[];
};

function createRenameHarness(): RenameHarness {
	const previousTmux = process.env.TMUX;
	const previousPane = process.env.TMUX_PANE;
	process.env.TMUX = "/tmp/tmux-1000/default,123,0";
	process.env.TMUX_PANE = "%42";

	const execCalls: Array<{ command: string; args: string[] }> = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const setSessionNameCalls: string[] = [];
	const appendEntryCalls: Array<[string, unknown]> = [];
	const commandHandlers: Record<string, (args: string, ctx: any) => Promise<void>> = {};
	const commands: string[] = [];

	tmuxWindowNameExtension({
		exec: async (command: string, args: string[]) => {
			execCalls.push({ command, args });
			return { code: 0, stdout: "@9\n" };
		},
		getSessionName: () => undefined,
		setSessionName: async (name: string) => {
			setSessionNameCalls.push(name);
		},
		appendEntry: async (type: string, data: unknown) => {
			appendEntryCalls.push([type, data]);
		},
		registerCommand(
			name: string,
			spec: { handler: (args: string, ctx: any) => Promise<void> },
		) {
			commands.push(name);
			commandHandlers[name] = spec.handler;
		},
		on() {},
	} as any);

	const ctx = {
		hasUI: true,
		ui: {
			notify(message: string, level: string) {
				notifications.push({ message, level });
			},
		},
		waitForIdle: async () => {},
		sessionManager: { getBranch: () => [] },
	};

	return {
		execCalls,
		notifications,
		setSessionNameCalls,
		appendEntryCalls,
		commands,
		run: async (args: string) => {
			try {
				await commandHandlers["rename"](args, ctx);
			} finally {
				if (previousTmux === undefined) delete process.env.TMUX;
				else process.env.TMUX = previousTmux;
				if (previousPane === undefined) delete process.env.TMUX_PANE;
				else process.env.TMUX_PANE = previousPane;
			}
		},
		runTitleConfig: async (args: string) => {
			await commandHandlers["title-config"](args, ctx);
		},
	};
}

test("buildRenameWindowArgs targets a captured window when available", () => {
	assert.deepEqual(buildRenameWindowArgs("Fix auth flow", "@7"), [
		"rename-window",
		"-t",
		"@7",
		"Fix auth flow",
	]);
});

test("buildRenameWindowArgs falls back to current window without a target", () => {
	assert.deepEqual(buildRenameWindowArgs("Fix auth flow"), [
		"rename-window",
		"Fix auth flow",
	]);
});

test("resolveTmuxWindowTarget uses TMUX_PANE and trims the returned window id", async () => {
	const calls: Array<{ command: string; args: string[] }> = [];
	const target = await resolveTmuxWindowTarget(
		async (command, args) => {
			calls.push({ command, args });
			return { code: 0, stdout: "@12\n" };
		},
		{ TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%42" },
	);

	assert.equal(target, "@12");
	assert.deepEqual(calls, [
		{
			command: "tmux",
			args: ["display-message", "-p", "-t", "%42", "#{window_id}"],
		},
	]);
});

test("resolveTmuxWindowTarget returns undefined outside tmux or when tmux fails", async () => {
	const outsideTmux = await resolveTmuxWindowTarget(async () => {
		throw new Error("should not run");
	}, {});
	assert.equal(outsideTmux, undefined);

	const failed = await resolveTmuxWindowTarget(
		async () => ({ code: 1, stdout: "" }),
		{ TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%42" },
	);
	assert.equal(failed, undefined);
});

test("isTmuxWindowNameExtensionDisabled accepts standard truthy env values", () => {
	for (const value of ["1", "true", "TRUE", " yes ", "on"]) {
		assert.equal(
			isTmuxWindowNameExtensionDisabled({ [DISABLE_ENV_VAR]: value }),
			true,
		);
	}
});

test("isTmuxWindowNameExtensionDisabled ignores empty and falsey-looking env values", () => {
	for (const value of [undefined, "", "0", "false", "no", "off", "disabled"]) {
		assert.equal(
			isTmuxWindowNameExtensionDisabled({ [DISABLE_ENV_VAR]: value }),
			false,
		);
	}
});

test("tmux extension registers rename, title-config, and lifecycle hooks", () => {
	const previous = process.env[DISABLE_ENV_VAR];
	delete process.env[DISABLE_ENV_VAR];

	try {
		const events: string[] = [];
		const commands: string[] = [];

		tmuxWindowNameExtension({
			on(event: string) {
				events.push(event);
			},
			registerCommand(name: string) {
				commands.push(name);
			},
		} as any);

		assert.equal(events.includes("session_start"), true);
		assert.equal(events.includes("before_agent_start"), true);
		assert.equal(events.includes("session_switch"), false);
		assert.deepEqual(commands, ["rename", "title-config"]);
	} finally {
		if (previous === undefined) delete process.env[DISABLE_ENV_VAR];
		else process.env[DISABLE_ENV_VAR] = previous;
	}
});

test("/rename with an argument uses that as the logical title and rendered tmux title", async () => {
	const harness = createRenameHarness();

	await harness.run("  Custom window name!!  ");

	assert.deepEqual(harness.execCalls, [
		{
			command: "tmux",
			args: ["display-message", "-p", "-t", "%42", "#{window_id}"],
		},
		{
			command: "tmux",
			args: ["rename-window", "-t", "@9", "π Custom window name (pi-window-title)"],
		},
	]);
	assert.deepEqual(harness.setSessionNameCalls, ["Custom window name"]);
	assert.deepEqual(harness.appendEntryCalls, [
		["pi-tmux-window-name/window", { windowName: "Custom window name" }],
	]);
	assert.deepEqual(harness.notifications, [
		{ message: "Renamed window: Custom window name", level: "info" },
	]);
});

test("/title-config generation off persists config and switches to Ready template", async () => {
	const harness = createRenameHarness();

	await harness.runTitleConfig("generation off");

	assert.ok(
		harness.appendEntryCalls.some(
			([type, data]) =>
				type === WINDOW_TITLE_CONFIG_ENTRY_TYPE &&
				(data as Record<string, unknown>).generationEnabled === false,
		),
	);
	assert.ok(
		harness.execCalls.some((call) => call.args.includes("π Ready (pi-window-title)")),
	);
});

test("parseTitleConfigCommand supports show template icon generation and reset", () => {
	assert.deepEqual(parseTitleConfigCommand(""), { action: "show" });
	assert.deepEqual(parseTitleConfigCommand("reset"), { action: "reset" });
	assert.deepEqual(parseTitleConfigCommand("generation on"), {
		action: "generation",
		value: true,
	});
	assert.deepEqual(parseTitleConfigCommand("icon ⚙"), {
		action: "icon",
		value: "⚙",
	});
	assert.deepEqual(parseTitleConfigCommand("template {icon} {title}"), {
		action: "template",
		value: "{icon} {title}",
	});
});
