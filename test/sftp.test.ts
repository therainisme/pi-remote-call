import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";
import { sftpWriteNewFile } from "../src/sftp.ts";

test("request files are written directly with exclusive private creation", async () => {
	let observedPath = "";
	let observedOptions: { flags?: string; mode?: number } = {};
	let content = "";
	const sftp = {
		createWriteStream(path: string, options: { flags: string; mode: number }) {
			observedPath = path;
			observedOptions = options;
			return new Writable({
				write(chunk, _encoding, callback) {
					content += chunk.toString("utf8");
					callback();
				},
			});
		},
	} as any;
	await sftpWriteNewFile(sftp, "/tmp/random-request.json", "beta");
	assert.equal(observedPath, "/tmp/random-request.json");
	assert.deepEqual(observedOptions, { flags: "wx", mode: 0o600 });
	assert.equal(content, "beta");
});

test("an exclusive-create collision never unlinks the existing path", async () => {
	let unlinkCalled = false;
	const sftp = {
		createWriteStream() {
			const stream = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
			process.nextTick(() => stream.emit("error", new Error("already exists")));
			return stream;
		},
		unlink(_path: string, callback: (error?: Error) => void) {
			unlinkCalled = true;
			callback();
		},
	} as any;
	await assert.rejects(sftpWriteNewFile(sftp, "/tmp/existing.json", "beta"), /already exists/);
	assert.equal(unlinkCalled, false);
});
