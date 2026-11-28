import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { createReadTool, type ReadOperations } from "@earendil-works/pi-coding-agent";
import { remoteReadOperations } from "../src/file-tools.ts";

test("Pi native read receives the remote POSIX path after local path resolution", async () => {
	const paths: string[] = [];
	const operations: ReadOperations = {
		access: async (path) => { paths.push(path); },
		readFile: async (path) => { paths.push(path); return Buffer.from("one\ntwo\n"); },
		detectImageMimeType: async () => null,
		createReadStream: (path) => { paths.push(path); return Readable.from([Buffer.from("one\ntwo\n")]); },
	};
	const tool = createReadTool("/", { operations: remoteReadOperations(operations) });
	const result = await tool.execute("call", { path: "/home/alice/notes.txt" });
	const text = result.content.find((block) => block.type === "text");
	assert.match(text && "text" in text ? text.text : "", /one/);
	assert.match(text && "text" in text ? text.text : "", /two/);
	assert.ok(paths.length > 0);
	assert.ok(paths.every((path) => path === "/home/alice/notes.txt"), paths.join(", "));
});
