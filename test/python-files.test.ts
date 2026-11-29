import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { formatPythonRead, pythonEditFile, pythonWriteFile, supportsPythonReadRange } from "../src/python-files.ts";

test("Python read formatting preserves native pagination notices", () => {
	const result = formatPythonRead("/tmp/a.txt", 2, 2, {
		content: "two\nthree",
		totalFileLines: 5,
		selectedLines: 2,
		selectedBytes: 9,
		firstLineBytes: 3,
		lastLineEmpty: false,
	});
	assert.equal(result.structuredContent, "two\nthree\n\n[2 more lines in file. Use offset=4 to continue.]");
	assert.equal(result.details, undefined);
});

test("Python read formatting handles a first line over the byte limit", () => {
	const result = formatPythonRead("/tmp/a.txt", 1, 1, {
		content: "",
		totalFileLines: 1,
		selectedLines: 1,
		selectedBytes: DEFAULT_MAX_BYTES + 1,
		firstLineBytes: DEFAULT_MAX_BYTES + 1,
		lastLineEmpty: false,
	});
	assert.match(result.structuredContent, /exceeds 50.0KB limit/);
	assert.equal(result.details?.truncation?.firstLineExceedsLimit, true);
});

test("Python read range support matches native streamable ranges", () => {
	assert.equal(supportsPythonReadRange(undefined, undefined), true);
	assert.equal(supportsPythonReadRange(1, 0), true);
	assert.equal(supportsPythonReadRange(1, -1), false);
	assert.equal(supportsPythonReadRange(1.5, 2), false);
});

test("an abort after a successful Python write does not erase the known result", async () => {
	const controller = new AbortController();
	const result = await pythonWriteFile({
		runPythonFileOperation: async () => {
			controller.abort();
			return { path: "/tmp/a.txt" };
		},
	}, "/tmp/a.txt", "new", controller.signal);
	assert.match(result.content[0].text, /Successfully wrote/);
});

test("Python edit responses keep native result details", async () => {
	const details = { diff: "+2 new", patch: "@@", firstChangedLine: 2 };
	const result = await pythonEditFile({
		runPythonFileOperation: async (request) => {
			assert.equal(request.operation, "edit");
			return { details };
		},
	}, "/tmp/a.txt", [{ oldText: "old", newText: "new" }]);
	assert.equal(result.details, details);
	assert.match(result.content[0].text, /Successfully replaced 1 block/);
});
