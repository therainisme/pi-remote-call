import assert from "node:assert/strict";
import test from "node:test";
import { parseHostProbe } from "../src/transport.ts";

test("host probe records the Python fast path and version", () => {
	const facts = parseHostProbe("alpha", "/home/alice", "host-a\nalice\nLinux\n/usr/bin/python3\n3.12.2\n", 0);
	assert.equal(facts.fileMode, "python");
	assert.deepEqual(facts.python, { path: "/usr/bin/python3", version: "3.12.2" });
});

test("host probe retains the SFTP compatibility path without Python", () => {
	const facts = parseHostProbe("alpha", "/home/alice", "host-a\nalice\nDarwin\n\n\n", 0);
	assert.equal(facts.fileMode, "sftp");
	assert.equal(facts.python, undefined);
});

test("host probe rejects a failed identity probe", () => {
	assert.throws(() => parseHostProbe("alpha", "/home/alice", "", 1), /Bash probe failed/);
});
