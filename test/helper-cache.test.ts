import assert from "node:assert/strict";
import test from "node:test";
import {
	PYTHON_HELPER_BYTES,
	PYTHON_HELPER_PROTOCOL,
	PYTHON_HELPER_SHA256,
	PYTHON_HELPER_SOURCE,
	pythonHelperCachePath,
	helperCacheErrorMessage,
} from "../src/remote-helper.ts";


test("helper cache identity contains the protocol and complete source hash", () => {
	assert.equal(PYTHON_HELPER_PROTOCOL, 1);
	assert.match(PYTHON_HELPER_SHA256, /^[0-9a-f]{64}$/);
	assert.equal(PYTHON_HELPER_BYTES, Buffer.byteLength(PYTHON_HELPER_SOURCE, "utf8"));
	assert.equal(
		pythonHelperCachePath("/home/alice"),
		`/home/alice/.pi/agent/cache/pi-remote-call/helper-v1-${PYTHON_HELPER_SHA256}.py`,
	);
});

test("helper cache diagnostics redact home paths and control characters", () => {
	const message = helperCacheErrorMessage(
		"install helper",
		new Error("permission denied\nat /home/alice/.pi/cache\u0000"),
		"/home/alice",
	);
	assert.equal(message, "install helper: permission denied at ~/.pi/cache");
});
