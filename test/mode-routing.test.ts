import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HostManager } from "../src/host-manager.ts";
import { registerRemoteTools } from "../src/tools.ts";

function toolsFor(connection: Record<string, unknown>) {
	const registered = new Map<string, any>();
	const pi = { registerTool: (tool: any) => registered.set(tool.name, tool) } as unknown as ExtensionAPI;
	const manager = {
		config: { version: 1, hosts: ["alpha"] },
		// Simulate the transport guard without opening a real SFTP channel.
		use: async (_host: string, _signal: unknown, run: Function) => run({ ...connection, mutate: (_path: string, _op: string, _signal: unknown, run: Function) => run() }),
		list: () => [{ host: "alpha", connected: true }],
	} as unknown as HostManager;
	registerRemoteTools(pi, manager);
	return registered;
}

test("a Python edit failure is not replayed through SFTP", async () => {
	let fallbackCalled = false;
	const tools = toolsFor({
		facts: { home: "/home/alice", fileMode: "python" },
		runPythonFileOperation: async () => { throw new Error("helper failed"); },
		editOperations: () => ({
			access: async () => { fallbackCalled = true; },
			readFile: async () => { fallbackCalled = true; return Buffer.from("old"); },
			writeFile: async () => { fallbackCalled = true; },
		}),
	});
	await assert.rejects(
		tools.get("remote_edit").execute("call", { host: "alpha", path: "a.txt", edits: [{ oldText: "old", newText: "new" }] }),
		/helper failed/,
	);
	assert.equal(fallbackCalled, false);
});
test("Python read sends only the requested range to the helper", async () => {
	let request: any;
	const tools = toolsFor({
		facts: { home: "/home/alice", fileMode: "python" },
		runPythonFileOperation: async (value: unknown) => {
			request = value;
			return {
				content: "two",
				totalFileLines: 3,
				selectedLines: 1,
				selectedBytes: 3,
				firstLineBytes: 3,
				lastLineEmpty: false,
			};
		},
		readOperations: () => { throw new Error("must not use SFTP fallback"); },
	});
	const result = await tools.get("remote_read").execute("call", { host: "alpha", path: "a.txt", offset: 2, limit: 1 });
	assert.deepEqual(request, { operation: "read", path: "/home/alice/a.txt", offset: 2, limit: 1 });
	assert.match(result.structuredContent, /two/);
});

test("a host without Python retains native SFTP streaming reads", async () => {
	const tools = toolsFor({
		facts: { home: "/home/alice", fileMode: "sftp" },
		runPythonFileOperation: async () => { throw new Error("must not call Python"); },
		readOperations: () => ({
			access: async () => {},
			readFile: async () => Buffer.from("one\ntwo\n"),
			detectImageMimeType: async () => null,
			createReadStream: () => Readable.from([Buffer.from("one\ntwo\n")]),
		}),
	});
	const result = await tools.get("remote_read").execute("call", { host: "alpha", path: "a.txt", limit: 1 });
	assert.match(result.structuredContent, /one/);
	assert.match(result.structuredContent, /more lines in file/);
});


test("a host without Python retains the 0.1.1 SFTP edit path", async () => {
	let written = "";
	const tools = toolsFor({
		facts: { home: "/home/alice", fileMode: "sftp" },
		editOperations: () => ({
			access: async () => {},
			readFile: async () => Buffer.from("old"),
			writeFile: async (_path: string, content: string) => { written = content; },
		}),
	});
	const result = await tools.get("remote_edit").execute("call", {
		host: "alpha",
		path: "a.txt",
		edits: [{ oldText: "old", newText: "new" }],
	});
	assert.equal(written, "new");
	assert.match(result.content[0].text, /Successfully replaced/);
});

test("Python write receives one absolute-path request and no SFTP fallback", async () => {
	let request: any;
	let fallbackCalled = false;
	const tools = toolsFor({
		facts: { home: "/home/alice", fileMode: "python" },
		runPythonFileOperation: async (value: unknown) => { request = value; return {}; },
		writeOperations: () => ({
			mkdir: async () => { fallbackCalled = true; },
			writeFile: async () => { fallbackCalled = true; },
		}),
	});
	const result = await tools.get("remote_write").execute("call", { host: "alpha", path: "dir/a.txt", content: "content" });
	assert.deepEqual(request, { operation: "write", path: "/home/alice/dir/a.txt", content: "content" });
	assert.equal(result.content[0].text, "Successfully wrote to dir/a.txt");
	assert.equal(fallbackCalled, false);
});

test("SFTP rejects invalid UTF-8 and oversized inputs before writing", async () => {
	for (const [bytes, code] of [[Buffer.from([65, 255]), "E_REMOTE_ENCODING"], [Buffer.alloc(8388609), "E_REMOTE_SIZE"]] as const) {
		const tools = toolsFor({
			facts: { home: "/home/alice", fileMode: "sftp" },
			editOperations: () => ({
				access: async () => {}, readFile: async () => bytes,
				writeFile: async () => assert.fail("must not write"),
			}),
		});
		await assert.rejects(tools.get("remote_edit").execute("call", {
			host: "alpha", path: "file", edits: [{ oldText: "A", newText: "B" }],
		}), { code });
	}
});

test("registered SFTP tools preserve unaffected anchors and reject wrong sessions", async () => {
	let file = "one\ntwo\nthree\n";
	const tools = toolsFor({ facts: { fileMode: "sftp", home: "/home/me" }, editOperations: () => ({
		readFile: async () => Buffer.from(file),
		writeFile: async (_path: string, text: string) => { file = text; },
	}) });
	const call = (name: string, args: object, session = "s") => tools.get(name).execute("call", { host: "alpha", ...args }, undefined, undefined,
		{ sessionManager: { getSessionId: () => session } });
	const read = await call("remote_read", { path: "test", anchors: true });
	const [a,b,c] = read.structuredContent.split("\n").map((s: string) => s.slice(0,5));
	const first = { remove_from: a, remove_to: a, text: "1" };
	await assert.rejects(call("remote_replace", first, "other"), /STALE/);
	await call("remote_replace", { remove_from: b, remove_to: b, text: "2\nsecond" });
	await call("remote_replace", { remove_from: c, remove_to: c, text: "3" });
	assert.equal(file, "one\n2\nsecond\n3\n");
	file = "external\n";
	await assert.rejects(call("remote_replace", first), /│external/);
	assert.equal(file, "external\n");
});

test("one atomic SFTP batch returns reusable fresh anchors in file order", async () => {
	let file = "a\r\nb\r\nc\r\nd";
	let writes = 0, reads = 0;
	const tools = toolsFor({ facts: { fileMode: "sftp", home: "/home/me" }, editOperations: () => ({
		readFile: async () => { reads++; return Buffer.from(file); },
		writeFile: async (_path: string, value: string) => { writes++; file = value; },
	}) });
	const call = (args: object) => tools.get("remote_replace").execute("id", { host: "alpha", ...args });
	const read = await tools.get("remote_read").execute("id", { host: "alpha", path: "file", anchors: true });
	const [a,b,c,d] = read.structuredContent.split("\n").map((line: string) => line.slice(0,5));
	const change = (id: string, text: string) => ({ remove_from: id, remove_to: id, text });
	await assert.rejects(call({ edits: [change(a,"one"), change(a,"two")] }), /Overlapping/);
	await assert.rejects(call({ edits: [change(a,"one")], ...change(c,"three") }), /OR/);
	await assert.rejects(call({ edits: [change(a,"one"), change("!", "two")] }), /STALE/);
	assert.equal(writes, 0);
	const result = await call({ edits: [change(c,"字"), change(a,"one\nextra")] });
	assert.equal(file, "one\r\nextra\r\nb\r\n字\r\nd");
	assert.equal(writes, 1);
	assert.equal(reads, 2);
	const preview = result.content[0].text;
	assert.match(preview, /@@ Line 1 @@[^]*│one\n\+[a-z]{5}│extra[^]*@@ Line 4 @@[^]*│字/);
	const fresh = preview.match(/([a-z]{5})│字/)[1];
	await assert.rejects(call(change(c, "old")), /STALE/);
	await call({ edits: [change(d,""), change(fresh,"new"), change(b,"B")] });
	assert.equal(file, "one\r\nextra\r\nB\r\nnew");
	assert.equal(writes, 2);
});
