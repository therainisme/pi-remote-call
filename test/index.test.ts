import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piRemoteCall from "../src/index.ts";

test("extension entry loads the example config and registers tools, command, and cleanup", async () => {
	const previous = process.env.PI_REMOTE_CALL_CONFIG;
	process.env.PI_REMOTE_CALL_CONFIG = join(process.cwd(), "pi-remote-call.json.example");
	const tools: string[] = [];
	let command: ((args: string, ctx: any) => Promise<void>) | undefined;
	let shutdown: (() => void) | undefined;
	const pi = {
		registerTool: (tool: any) => { tools.push(tool.name); },
		registerCommand: (_name: string, definition: any) => { command = definition.handler; },
		on: (event: string, handler: () => void) => { if (event === "session_shutdown") shutdown = handler; },
	} as unknown as ExtensionAPI;
	try {
		piRemoteCall(pi);
		assert.equal(tools.length, 5);
		assert.equal(typeof command, "function");
		assert.equal(typeof shutdown, "function");
		const notices: string[] = [];
		await command!("list", { ui: { notify: (text: string) => notices.push(text) } });
		assert.match(notices[0], /server-a — disconnected/);
		assert.match(notices[0], /server-b — disconnected/);
		shutdown!();
	} finally {
		if (previous === undefined) delete process.env.PI_REMOTE_CALL_CONFIG;
		else process.env.PI_REMOTE_CALL_CONFIG = previous;
	}
});
