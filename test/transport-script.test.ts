import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { watchdogScript } from "../src/transport.ts";

function runLocalBash(script: string, cancel = false): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn("bash", ["-c", script], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data) => { stdout += data; });
		child.stderr.on("data", (data) => { stderr += data; });
		child.once("error", reject);
		child.once("close", (code) => resolve({ code, stdout, stderr }));
		if (cancel) child.stdin.end();
	});
}

test("watchdog script preserves stdout, stderr, and exit status", async () => {
	const result = await runLocalBash(watchdogScript("printf stdout; printf stderr >&2; exit 7", process.cwd()));
	assert.equal(result.code, 7);
	assert.equal(result.stdout, "stdout");
	assert.equal(result.stderr, "stderr");
});

test("watchdog script closes cleanly after a successful command", async () => {
	const result = await runLocalBash(watchdogScript("printf ok", process.cwd()));
	assert.deepEqual(result, { code: 0, stdout: "ok", stderr: "" });
});

test("stdin EOF activates the watchdog and terminates the command process group", async () => {
	const started = Date.now();
	const result = await runLocalBash(watchdogScript("sleep 30", process.cwd()), true);
	assert.notEqual(result.code, 0);
	assert.ok(Date.now() - started < 5_000, "watchdog did not stop the command promptly");
});
