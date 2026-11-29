import assert from "node:assert/strict";
import test from "node:test";
import type { EditOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import {
	applyExactEdits,
	editRemoteFile,
	generateEditDetails,
	nativeToolPathToRemote,
	writeRemoteFile,
} from "../src/file-tools.ts";

test("applyExactEdits applies disjoint edits against the same original", () => {
	const result = applyExactEdits("alpha\nbeta\ngamma", [
		{ oldText: "gamma", newText: "G" },
		{ oldText: "alpha", newText: "A" },
	], "sample.txt");
	assert.equal(result.newContent, "A\nbeta\nG");
	assert.deepEqual(result.replacements.map((item) => item.editIndex), [1, 0]);
});

test("applyExactEdits rejects empty, missing, duplicate, overlapping, and no-op edits", () => {
	assert.throws(() => applyExactEdits("abc", [{ oldText: "", newText: "x" }], "f"), /must not be empty/);
	assert.throws(() => applyExactEdits("abc", [{ oldText: "z", newText: "x" }], "f"), /Could not find/);
	assert.throws(() => applyExactEdits("x x", [{ oldText: "x", newText: "y" }], "f"), /not unique/);
	assert.throws(
		() => applyExactEdits("alpha beta gamma", [
			{ oldText: "alpha beta", newText: "a" },
			{ oldText: "beta gamma", newText: "g" },
		], "f"),
		/overlap/,
	);
	assert.throws(() => applyExactEdits("abc", [{ oldText: "b", newText: "b" }], "f"), /No changes/);
});

test("editRemoteFile resolves home paths and preserves BOM and CRLF", async () => {
	let accessed = "";
	let writtenPath = "";
	let written = "";
	const operations: EditOperations = {
		access: async (path) => { accessed = path; },
		readFile: async () => Buffer.from("\uFEFFalpha\r\nbeta\r\ngamma\r\n"),
		writeFile: async (path, content) => { writtenPath = path; written = content; },
	};
	const result = await editRemoteFile("/home/alice", undefined, "notes.txt", [{ oldText: "beta", newText: "one\ntwo" }], operations);
	assert.equal(accessed, "/home/alice/notes.txt");
	assert.equal(writtenPath, "/home/alice/notes.txt");
	assert.equal(written, "\uFEFFalpha\r\none\r\ntwo\r\ngamma\r\n");
	assert.equal(result.details.firstChangedLine, 2);
	assert.match(result.details.diff, /\+2 one/);
	assert.match(result.details.patch, /--- notes.txt/);
});

test("writeRemoteFile uses per-call cwd and creates remote POSIX parents", async () => {
	let directory = "";
	let path = "";
	const operations: WriteOperations = {
		mkdir: async (value) => { directory = value; },
		writeFile: async (value) => { path = value; },
	};
	await writeRemoteFile("/home/alice", "~/work", "config/app.json", "{}", operations);
	assert.equal(directory, "/home/alice/work/config");
	assert.equal(path, "/home/alice/work/config/app.json");
});

test("writeRemoteFile observes an already-aborted signal without I/O", async () => {
	const controller = new AbortController();
	controller.abort();
	let called = false;
	await assert.rejects(writeRemoteFile("/home/alice", undefined, "a", "b", {
		mkdir: async () => { called = true; },
		writeFile: async () => { called = true; },
	}, controller.signal), /aborted/);
	assert.equal(called, false);
});

test("an in-flight aborted SFTP write reports an unknown target outcome", async () => {
	const controller = new AbortController();
	const operations: WriteOperations = {
		mkdir: async () => {},
		writeFile: async () => {
			controller.abort();
			throw new Error("channel closed");
		},
	};
	await assert.rejects(
		writeRemoteFile("/home/alice", undefined, "a.txt", "new", operations, controller.signal, "server-a"),
		(error: any) => error.code === "E_REMOTE_FILE_UNKNOWN"
			&& error.outcome === "unknown"
			&& /server-a/.test(error.message)
			&& /Inspect the target/.test(error.hint),
	);
});

test("an abort after a successful SFTP write does not erase the known result", async () => {
	const controller = new AbortController();
	const operations: WriteOperations = {
		mkdir: async () => {},
		writeFile: async () => controller.abort(),
	};
	const result = await writeRemoteFile("/home/alice", undefined, "a.txt", "new", operations, controller.signal, "server-a");
	assert.match(result.content[0].text, /Successfully wrote/);
});

test("editRemoteFile does not serialize same-path calls", async () => {
	let readCount = 0;
	const releaseReads: Array<() => void> = [];
	const operations: EditOperations = {
		access: async () => {},
		readFile: () => {
			readCount++;
			return new Promise<Buffer>((resolve) => releaseReads.push(() => resolve(Buffer.from("alpha beta"))));
		},
		writeFile: async () => {},
	};
	const first = editRemoteFile("/home/alice", undefined, "same.txt", [{ oldText: "alpha", newText: "A" }], operations);
	const second = editRemoteFile("/home/alice", undefined, "same.txt", [{ oldText: "beta", newText: "B" }], operations);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(readCount, 2, "both reads started without a per-path mutation queue");
	for (const release of releaseReads) release();
	await Promise.all([first, second]);
});

test("generateEditDetails returns Pi-native diff details", () => {
	const details = generateEditDetails("a.txt", "one\ntwo\nthree\n", "one\n2\nthree\n");
	assert.equal(details.firstChangedLine, 2);
	assert.match(details.diff, /-2 two/);
	assert.match(details.diff, /\+2 2/);
	assert.match(details.patch, /@@/);
});

test("nativeToolPathToRemote reverses Windows drive/root conversion only on Windows", () => {
	const input = process.platform === "win32" ? "D:\\home\\alice\\a.txt" : "/home/alice/a.txt";
	assert.equal(nativeToolPathToRemote(input), "/home/alice/a.txt");
});
