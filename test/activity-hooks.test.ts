import assert from "node:assert/strict";
import test from "node:test";
import tmuxWindowNameExtension from "../extensions/index.ts";
import {
	DEFAULT_WINDOW_TITLE_CONFIG,
	buildWindowTitle,
	WINDOW_TITLE_CONFIG_ENTRY_TYPE,
} from "../extensions/activity.ts";

type EventHarness = {
	events: Record<string, ((event: any, ctx: any) => Promise<void>)>;
	execCalls: Array<{ command: string; args: string[] }>;
	setSessionNameCalls: string[];
	appendEntryCalls: Array<[string, unknown]>;
	commandHandlers: Record<string, ((args: string, ctx: any) => Promise<void>)>;
};

function createEventHarness(options?: { initialSessionName?: string }): EventHarness {
	process.env.TMUX = "/tmp/tmux-1000/default,123,0";
	process.env.TMUX_PANE = "%42";

	const events: Record<string, ((event: any, ctx: any) => Promise<void>)> = {};
	const commandHandlers: Record<string, ((args: string, ctx: any) => Promise<void>)> = {};
	const execCalls: Array<{ command: string; args: string[] }> = [];
	let sessionName = options?.initialSessionName;
	const setSessionNameCalls: string[] = [];
	const appendEntryCalls: Array<[string, unknown]> = [];

	tmuxWindowNameExtension({
		exec: async (command: string, args: string[]) => {
			execCalls.push({ command, args });
			return { code: 0, stdout: "@9\n" };
		},
		getSessionName: () => sessionName,
		setSessionName: async (name: string) => {
			sessionName = name;
			setSessionNameCalls.push(name);
		},
		appendEntry: async (type: string, data: unknown) => {
			appendEntryCalls.push([type, data]);
		},
		registerCommand(
			name: string,
			spec: { handler: (args: string, ctx: any) => Promise<void> },
		) {
			commandHandlers[name] = spec.handler;
		},
		on(event: string, handler: (event: any, ctx: any) => Promise<void>) {
			events[event] = handler;
		},
	} as any);

	return {
		events,
		execCalls,
		setSessionNameCalls,
		appendEntryCalls,
		commandHandlers,
	};
}

test("buildWindowTitle uses π template defaults", () => {
	const rendered = buildWindowTitle({
		title: "Fix auth flow",
		isActive: false,
		cwd: "demo-project",
	});

	assert.equal(rendered, "π Fix auth flow (demo-project)");
	assert.equal(
		buildWindowTitle({ isActive: true, cwd: "demo-project" }),
		"π ... (demo-project)",
	);
	assert.equal(
		buildWindowTitle({ isActive: false, cwd: "demo-project" }),
		"π Ready (demo-project)",
	);
});

test("agent activity hooks switch between active and idle templates", async () => {
	const harness = createEventHarness();
	const ctx = {
		hasUI: false,
		waitForIdle: async () => {},
		sessionManager: { getBranch: () => [] },
	};

	await harness.commandHandlers["rename"]("Fix auth flow", ctx);
	harness.execCalls.length = 0;

	await harness.events["agent_start"]({}, ctx);
	assert.ok(
		harness.execCalls.some((call) => call.args.includes("π ... (pi-window-title)")),
		"Should show active template while the agent is running",
	);

	harness.execCalls.length = 0;
	await harness.events["agent_end"]({}, ctx);
	assert.ok(
		harness.execCalls.some((call) =>
			call.args.includes("π Fix auth flow (pi-window-title)"),
		),
		"Should restore idle title after agent ends",
	);
});

test("session_shutdown restores idle template", async () => {
	const harness = createEventHarness();
	const ctx = {
		hasUI: false,
		waitForIdle: async () => {},
		sessionManager: { getBranch: () => [] },
	};

	await harness.commandHandlers["rename"]("Cleanup tests", ctx);
	await harness.events["agent_start"]({}, ctx);
	harness.execCalls.length = 0;

	await harness.events["session_shutdown"]({}, ctx);
	assert.ok(
		harness.execCalls.some((call) =>
			call.args.includes("π Cleanup tests (pi-window-title)"),
		),
		"Should restore idle title on shutdown",
	);
});

test("restored session reuses saved title config and window name", async () => {
	const harness = createEventHarness({ initialSessionName: "Restored Name" });
	const ctx = {
		hasUI: false,
		sessionManager: {
			getBranch: () => [
				{
					type: "custom",
					customType: WINDOW_TITLE_CONFIG_ENTRY_TYPE,
					data: {
						...DEFAULT_WINDOW_TITLE_CONFIG,
						icon: "PI",
						template: "{icon} {body}",
					},
				},
				{
					type: "custom",
					customType: "pi-tmux-window-name/window",
					data: { windowName: "Restored Name" },
				},
			],
		},
	};

	await harness.events["session_start"]({}, ctx as any);
	harness.execCalls.length = 0;
	await harness.events["agent_start"]({}, ctx as any);

	assert.ok(
		harness.execCalls.some((call) => call.args.includes("PI ...")),
		"Should use restored config for active rendering",
	);
});
