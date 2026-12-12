import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { HostManager } from "../src/host-manager.ts";
import { SshConnection } from "../src/transport.ts";
import { fileDeadline, validateNumber } from "../src/deadline.ts";
import { ConnectionDiagnosticLog } from "../src/diagnostics.ts";

const config = { version: 1 as const, hosts: ["alpha"] };

function fake() {
	return { isOpen: true, facts: { alias: "alpha" }, close() { Object.assign(this, { isOpen: false }); } } as unknown as SshConnection;
}

test("one cancelled waiter does not terminate another's connection", async t => {
	let attempts = 0;
	const connection = fake();
	let finish!: () => void;
	t.mock.method(SshConnection, "connect", (_host: string, _observer: unknown, signal: AbortSignal) => {
		attempts++;
		return new Promise(resolve => { finish = () => { assert(!signal.aborted); resolve(connection); }; });
	});
	const manager = new HostManager(config, 10);
	const cancel = new AbortController();
	const first = manager.use("alpha", cancel.signal, async () => assert.fail());
	const other = manager.use("alpha", undefined, async current => {
		await sleep(35);
		assert.equal(current.isOpen, true);
	});
	cancel.abort();
	await assert.rejects(first, { name: "AbortError" });
	finish();
	await other;
	assert.equal(attempts, 1);
	await sleep(35);
	assert.equal(connection.isOpen, false);
});

test("last waiter aborts pending transport and closes a late result", async t => {
	const connection = fake();
	let finish!: () => void;
	t.mock.method(SshConnection, "connect", (_host: string, _observer: unknown, signal: AbortSignal) =>
		new Promise(resolve => { finish = () => { assert(signal.aborted); resolve(connection); }; }));
	const manager = new HostManager(config);
	const cancel = new AbortController();
	const first = manager.use("alpha", cancel.signal, async () => assert.fail());
	cancel.abort();
	await assert.rejects(first, { name: "AbortError" });
	finish();
	await sleep(0);
	assert.equal(connection.isOpen, false);
});

test("diagnostics use a fresh transport and leave unobserved checks unset", async t => {
	const pool = fake(), fresh = fake();
	t.mock.method(SshConnection, "connect", async (_host: string, observer: any) => {
		if (!observer) return pool;
		observer({ hop: "alpha", stage: "transport", status: "passed" });
		return fresh;
	});
	const manager = new HostManager(config);
	await manager.use("alpha", undefined, async () => {});
	const log = new ConnectionDiagnosticLog();
	await manager.diagnose("alpha", log.observe);
	assert.equal(log.checks("alpha").transport, true);
	assert.equal(log.checks("alpha").hostKey, null);
	assert(!fresh.isOpen && pool.isOpen);
	manager.closeAll();
});

test("file deadlines distinguish pending work and interrupted mutations", async () => {
	await Promise.all((["read", "write", "edit"] as const).map(async op => {
		let signal!: AbortSignal;
		const work = fileDeadline("alpha", op, 1, undefined, (s, started) => {
			signal = s;
			if (op === "write") started();
			return new Promise(() => {});
		});
		await assert.rejects(work, { code: op === "write" ? "E_REMOTE_FILE_UNKNOWN" : "E_TIMEOUT" });
		assert(signal.aborted);
	}));
});

test("numeric arguments reject out-of-range and non-integer values", () => {
	for (const name of ["offset", "limit", "timeout"]) {
		for (const value of [0, -1, Infinity, NaN, 0.5, 2 ** 31]) assert.throws(() => validateNumber(name, value));
		validateNumber(name, 1);
	}
	assert.throws(() => validateNumber("timeout", 86401));
});
