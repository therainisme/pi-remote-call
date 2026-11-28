import assert from "node:assert/strict";
import test from "node:test";
import { parsePythonHelperResponse } from "../src/python-protocol.ts";

const success = JSON.stringify({ ok: true, result: { content: "beta" } });

test("helper protocol parses stdout independently of stderr diagnostics", () => {
	const result = parsePythonHelperResponse("alpha", `${success}\n`, "simulated warning\n", 0) as { content: string };
	assert.equal(result.content, "beta");
});

test("helper protocol rejects stdout noise instead of guessing JSON boundaries", () => {
	assert.throws(
		() => parsePythonHelperResponse("alpha", `noise\n${success}\n`, "", 0),
		/returned invalid output/,
	);
});

test("helper protocol includes stderr when stdout is not valid JSON", () => {
	assert.throws(
		() => parsePythonHelperResponse("alpha", "not-json", "python failed", 1),
		/Remote stderr: python failed/,
	);
});

test("helper protocol preserves structured helper errors", () => {
	const output = JSON.stringify({ ok: false, error: { code: "E_REMOTE_FILE_CHANGED", message: "changed" } });
	assert.throws(() => parsePythonHelperResponse("alpha", output, "", 1), /changed/);
});
