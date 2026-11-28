import assert from "node:assert/strict";
import test from "node:test";
import { assertKnownHost, parseConfig } from "../src/config.ts";
import { RemoteCallError } from "../src/errors.ts";

test("parseConfig accepts a minimal SSH alias allowlist", () => {
	assert.deepEqual(parseConfig('{"version":1,"hosts":["server-a","server-b"]}'), {
		version: 1,
		hosts: ["server-a", "server-b"],
	});
});

test("parseConfig rejects malformed or ambiguous allowlists", () => {
	const invalid = [
		"null",
		"{}",
		'{"version":2,"hosts":["a"]}',
		'{"version":1,"hosts":[]}',
		'{"version":1,"hosts":["a","a"]}',
		'{"version":1,"hosts":["bad alias"]}',
		'{"version":1,"hosts":[1]}',
		'{"version":1,"hosts":["-option"]}',
		'{"version":1,"hosts":["a"],"description":"not allowed"}',
	];
	for (const text of invalid) assert.throws(() => parseConfig(text), (error: unknown) => error instanceof RemoteCallError && error.code === "E_CONFIG");
});

test("assertKnownHost rejects aliases outside the allowlist", () => {
	const config = parseConfig('{"version":1,"hosts":["alpha"]}');
	assert.doesNotThrow(() => assertKnownHost(config, "alpha"));
	assert.throws(() => assertKnownHost(config, "other"), /E_UNKNOWN_HOST|Unknown SSH alias/);
});
