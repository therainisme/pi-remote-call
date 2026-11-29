import assert from "node:assert/strict";
import test from "node:test";
import { ExitMarkerFilter } from "../src/exit-marker.ts";

const token = "pi-remote-call-test-marker";

test("exit marker filter preserves output and parses a split completion marker", () => {
	const filter = new ExitMarkerFilter(token);
	const encoded = Buffer.from(`before\n${token}:7\nafter`);
	const first = encoded.subarray(0, 17);
	const second = encoded.subarray(17, 29);
	const third = encoded.subarray(29);
	const output = Buffer.concat([filter.push(first), filter.push(second), filter.push(third), filter.finish()]);
	assert.equal(output.toString("utf8"), "beforeafter");
	assert.equal(filter.status, 7);
});

test("exit marker filter preserves ordinary stderr and its unterminated tail", () => {
	const filter = new ExitMarkerFilter(token);
	const output = Buffer.concat([filter.push(Buffer.from("one")), filter.push(Buffer.from("two")), filter.finish()]);
	assert.equal(output.toString("utf8"), "onetwo");
	assert.equal(filter.status, undefined);
});

test("exit marker filter accepts status zero without exposing protocol bytes", () => {
	const filter = new ExitMarkerFilter(token);
	const output = Buffer.concat([filter.push(Buffer.from(`\n${token}:0\n`)), filter.finish()]);
	assert.equal(output.length, 0);
	assert.equal(filter.status, 0);
});

test("ordinary stderr is forwarded immediately unless a suffix can begin the marker", () => {
	const filter = new ExitMarkerFilter(token);
	assert.equal(filter.push(Buffer.from("short error")).toString("utf8"), "short error");
	assert.equal(filter.push(Buffer.from("line\n")).toString("utf8"), "line");
	assert.equal(filter.finish().toString("utf8"), "\n");
});
