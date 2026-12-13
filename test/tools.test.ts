import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HostManager } from "../src/host-manager.ts";
import { registerRemoteTools } from "../src/tools.ts";
import { RemoteCallError } from "../src/errors.ts";
import type { ConnectionDiagnosticObserver } from "../src/diagnostics.ts";

test("registerRemoteTools exposes six separate typed tools and a fixed host enum", () => {
	const registered = new Map<string, any>();
	const pi = { registerTool: (tool: any) => registered.set(tool.name, tool) } as unknown as ExtensionAPI;
	const manager = {
		config: { version: 1, hosts: ["alpha", "beta"] },
		list: () => [{ host: "alpha", connected: false }, { host: "beta", connected: false }],
	} as unknown as HostManager;
	registerRemoteTools(pi, manager);
	assert.deepEqual([...registered.keys()], ["remote_hosts", "remote_bash", "remote_read", "remote_write", "remote_edit", "remote_replace"]);
	for (const name of ["remote_bash", "remote_read", "remote_write", "remote_edit"]) {
		assert.deepEqual(registered.get(name).parameters.properties.host.enum, ["alpha", "beta"]);
		assert.equal(registered.get(name).parameters.properties.host.type, "string");
	}
	assert.deepEqual(registered.get("remote_hosts").parameters.properties.action.enum, ["list", "status", "diagnose"]);
	assert.equal(registered.get("remote_edit").parameters.properties.edits.minItems, 1);
});

test("remote_hosts list does not open a connection", async () => {
	const registered = new Map<string, any>();
	const pi = { registerTool: (tool: any) => registered.set(tool.name, tool) } as unknown as ExtensionAPI;
	const manager = {
		config: { version: 1, hosts: ["alpha"] },
		list: () => [{ host: "alpha", connected: false }],
		get: () => { throw new Error("must not connect"); },
	} as unknown as HostManager;
	registerRemoteTools(pi, manager);
	const result = await registered.get("remote_hosts").execute("call", { action: "list" });
	assert.match(result.content[0].text, /"connected": false/);
});

test("remote_hosts diagnose returns the failed stage and a sanitized error", async () => {
	const registered = new Map<string, any>();
	const pi = { registerTool: (tool: any) => registered.set(tool.name, tool) } as unknown as ExtensionAPI;
	const manager = {
		config: { version: 1, hosts: ["alpha"] },
		list: () => [{ host: "alpha", connected: false }],
		diagnose: async (host: string, observer?: ConnectionDiagnosticObserver) => {
			observer?.({ hop: host, stage: "sshConfig", status: "started" });
			observer?.({ hop: host, stage: "sshConfig", status: "passed" });
			observer?.({ hop: host, stage: "transport", status: "started", transport: "direct" });
			observer?.({ hop: host, stage: "transport", status: "passed" });
			observer?.({ hop: host, stage: "hostKey", status: "started" });
			throw new RemoteCallError("E_HOST_KEY_CHANGED", "host key changed\nsecret-stack", "Verify the host key");
		},
	} as unknown as HostManager;
	registerRemoteTools(pi, manager);
	const result = await registered.get("remote_hosts").execute("call", { action: "diagnose", host: "alpha" });
	assert.equal(result.details.ok, false);
	assert.equal(result.details.checks.sshConfig, true);
	assert.equal(result.details.checks.transport, true);
	assert.equal(result.details.checks.hostKey, false);
	assert.equal(result.details.checks.authentication, null);
	assert.equal(result.details.error.code, "E_HOST_KEY_CHANGED");
	assert.equal(result.details.error.message.includes("\n"), false);
	assert.equal("stack" in result.details.error, false);
	assert.equal(result.details.stages.at(-1).status, "failed");
});

test("Bash timeout includes waiting for the host, before dispatch", async () => {
	let bash!: any, active!: AbortSignal;
	const pi = { registerTool: (tool: any) => { if (tool.name === "remote_bash") bash = tool; } } as unknown as ExtensionAPI;
	const manager = { config: {hosts:["alpha"]}, use: (_: string, signal: AbortSignal) => {
		active = signal;
		return new Promise(() => {});
	} } as unknown as HostManager;
	registerRemoteTools(pi, manager);
	await assert.rejects(bash.execute("id", { host: "alpha", command: "true", timeout: 1 }), {code: "E_TIMEOUT"});
	assert(active.aborted);
});

test("six compact schemas and stable sanitized TUI headers", () => {
	const tools: any[] = [];
	registerRemoteTools({ registerTool: (tool: any) => tools.push(tool) } as unknown as ExtensionAPI,
		{ config: {hosts:["alpha","beta"]} } as unknown as HostManager);
	const bytes = tools.reduce((n, {name, description, parameters}) => n + Buffer.byteLength(JSON.stringify({ name, description, parameters })), 0);
	assert(bytes < 3900, "schema budget: " + bytes);
	const theme = { fg: (name: string, v: string) => name + ":" + v, bold: String };
	for (const tool of tools) {
		const render = () => tool.renderCall({ host: "alpha", path: "a\nb", content: "sensitive" }, theme, {durationMs: 42}).render(120).join("");
		const s = render();
		assert.match(s, /alpha.*a b.*42 ms/);
		assert(!s.includes("sensitive"));
		assert.equal(s, render());
	}
});
