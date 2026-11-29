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

test("a complete helper success envelope is authoritative when exit status is absent", () => {
	const result = parsePythonHelperResponse("alpha", success, "", null, true) as { content: string };
	assert.equal(result.content, "beta");
});

test("a success flag without a result cannot replace a missing exit status", () => {
	assert.throws(
		() => parsePythonHelperResponse("alpha", JSON.stringify({ ok: true }), "", null, true),
		(error: any) => error.code === "E_DISCONNECTED" && /without a result/.test(error.message),
	);
});

test("missing exit status with incomplete helper output remains an unknown outcome", () => {
	assert.throws(
		() => parsePythonHelperResponse("alpha", "{\"", "", null, true),
		(error: any) => error.code === "E_DISCONNECTED" && /outcome is unknown/.test(error.message),
	);
});

test("a null signalled exit is not treated as a successful helper exit", () => {
	assert.throws(() => parsePythonHelperResponse("alpha", success, "", null, false), /failed with exit code null/);
});
