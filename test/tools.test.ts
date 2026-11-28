import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HostManager } from "../src/host-manager.ts";
import { registerRemoteTools } from "../src/tools.ts";

test("registerRemoteTools exposes five separate typed tools and a fixed host enum", () => {
	const registered = new Map<string, any>();
	const pi = { registerTool: (tool: any) => registered.set(tool.name, tool) } as unknown as ExtensionAPI;
	const manager = {
		config: { version: 1, hosts: ["alpha", "beta"] },
		list: () => [{ host: "alpha", connected: false }, { host: "beta", connected: false }],
	} as unknown as HostManager;
	registerRemoteTools(pi, manager);
	assert.deepEqual([...registered.keys()], ["remote_hosts", "remote_bash", "remote_read", "remote_write", "remote_edit"]);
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
