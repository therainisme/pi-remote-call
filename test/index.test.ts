import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
		assert.equal(tools.length, 6);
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

test("reload validates before switching tool enums and rejects stale handles", async () => {
	const dir = mkdtempSync(join(tmpdir(), "remote-reload-"));
	const previous = process.env.PI_REMOTE_CALL_CONFIG;
	const config = join(dir, "hosts.json");
	process.env.PI_REMOTE_CALL_CONFIG = config;
	const tools = new Map<string, any>();
	let reload!: (args: string, ctx: any) => Promise<void>;
	const pi = {
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: (_: string, def: any) => { reload = def.handler; },
		on() {},
	} as unknown as ExtensionAPI;
	const notices: string[] = [];
	const ctx = { ui: { notify: (_: string, type: string) => notices.push(type) } };
	try {
		writeFileSync(config, JSON.stringify({version:1, hosts:["old"]}));
		piRemoteCall(pi);
		const old = tools.get("remote_bash");
		writeFileSync(config, "not json");
		await reload("reload", ctx);
		assert.equal(tools.get("remote_bash"), old);
		writeFileSync(config, JSON.stringify({version:1, hosts:["new"]}));
		await reload("reload", ctx);
		assert.deepEqual(notices, ["error", "info"]);
		assert.equal(tools.size, 6);
		for (const tool of tools.values()) assert.deepEqual(tool.parameters.properties.host.enum, ["new"]);
		await assert.rejects(old.execute("id", {host:"old", command:"true"}), {code:"E_UNKNOWN_HOST"});
		await assert.rejects(tools.get("remote_bash").execute("id", {host:"old", command:"true"}), {code:"E_UNKNOWN_HOST"});
	} finally {
		if (previous === undefined) delete process.env.PI_REMOTE_CALL_CONFIG;
		else process.env.PI_REMOTE_CALL_CONFIG = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
