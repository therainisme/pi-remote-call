import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { SshConnection } from "../src/transport.ts";

function fakeConnection() {
	const channel = new EventEmitter() as any;
	channel.stdout = new PassThrough();
	channel.stderr = new PassThrough();
	channel.eof = () => undefined;
	channel.close = () => undefined;
	let command = "";
	const client = Object.assign(new EventEmitter(), {
	exec(value: string, callback: (error: unknown, channel: any) => void) {
		command = value;
		callback(undefined, channel);
	},
	});
	const connection = Object.create(SshConnection.prototype) as any;
	connection.client = client;
	connection.closed = false;
	connection.facts = { alias: "server-a", home: "/tmp" };
	return { connection, channel, command: () => command };
}

test("a watchdog completion marker recovers the real exit code when SSH exit-status is absent", async () => {
	const { connection, channel, command } = fakeConnection();
	let output = "";
	const pending = connection.exec("exit 7", "/tmp", { onData: (data: Buffer) => (output += data.toString("utf8")) });
	await new Promise((resolve) => setImmediate(resolve));
	const token = command().match(/pi-remote-call-exit-[0-9a-f]{24}/)?.[0];
	assert(token);
	channel.stderr.write(`visible\n${token}:7\n`, () => channel.emit("close"));
	const result = await pending;
	assert.equal(result.exitCode, 7);
	assert.equal(result.missingExitStatus, false);
	assert.equal(output, "visible");
});

test("a channel close without exit-status or completion marker remains an unknown outcome", async () => {
	const { connection, channel } = fakeConnection();
	const pending = connection.exec("exit 0", "/tmp", { onData: () => undefined });
	await new Promise((resolve) => setImmediate(resolve));
	channel.emit("close");
	await assert.rejects(pending, (error: any) => error.code === "E_DISCONNECTED" && /completion marker/.test(error.message));
});

test("an ordinary SSH exit-status remains authoritative", async () => {
	const { connection, channel } = fakeConnection();
	const pending = connection.exec("exit 9", "/tmp", { onData: () => undefined });
	await new Promise((resolve) => setImmediate(resolve));
	channel.emit("exit", 9);
	channel.emit("close");
	const result = await pending;
	assert.equal(result.exitCode, 9);
	assert.equal(result.missingExitStatus, false);
});

test("lost SSH client settles a mutation even without a channel close event", async () => {
	const { connection } = fakeConnection();
	const pending = connection.exec("helper", "/tmp", { onData: () => undefined, fileOperation: "write" });
	await new Promise(resolve => setImmediate(resolve));
	connection.client.emit("close");
	await assert.rejects(pending, { code: "E_REMOTE_FILE_UNKNOWN" });
});

test("a signal exit without numeric status is unknown, never success", async () => {
	const { connection, channel } = fakeConnection();
	const pending = connection.exec("true", "/tmp", { onData() {} });
	await new Promise(resolve => setImmediate(resolve));
	channel.emit("exit", null, "KILL");
	channel.emit("close");
	await assert.rejects(pending, { code: "E_DISCONNECTED" });
});
