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

test("per-host admission is FIFO, cancelable and independent across aliases", async t => {
	t.mock.method(SshConnection, "connect", async () => fake());
	const manager = new HostManager({ ...config, hosts: ["alpha","beta"], maxConcurrentPerHost: 1 });
	const cancel = new AbortController();
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const order: number[] = [];
	const first = manager.use("alpha", undefined, async () => gate);
	const next = manager.use("alpha", undefined, async () => { order.push(2); });
	const skipped = manager.use("alpha", cancel.signal, async () => assert.fail());
	const last = manager.use("alpha", undefined, async () => { order.push(3); });
	cancel.abort();
	await assert.rejects(skipped, {name: "AbortError"});
	await manager.use("beta", undefined, async () => { order.push(1); });
	assert.deepEqual(order, [1]);
	release();
	await Promise.all([first, next, last]);
	assert.deepEqual(order, [1,2,3]);
	manager.retire();
	await assert.rejects(manager.use("alpha", undefined, async () => assert.fail()), { code: "E_CLOSED" });
});

test("after inactivity a failed health probe reconnects once; a failed callback is never replayed", async t => {
	let now = 0, attempts = 0, probes = 0, calls = 0;
	t.mock.method(Date, "now", () => now);
	t.mock.method(SshConnection, "connect", async () => {
		attempts++;
		return Object.assign(fake(), { checkAlive: async () => { probes++; throw Error("lost"); } });
	});
	const manager = new HostManager(config);
	await manager.use("alpha", undefined, async () => {});
	now += 35_000;
	await Promise.all([1,2].map(() => manager.use("alpha", undefined, async () => {})));
	await assert.rejects(manager.use("alpha", undefined, async () => { calls++; throw Error("disconnected"); }));
	assert.deepEqual([probes, attempts, calls], [1,2,1]);
	manager.closeAll();
});

test("adaptive idle expires after 5 minutes plus recent reuses; explicit seconds win", async t => {
	t.mock.timers.enable({apis: ["setTimeout", "Date"]});
	t.mock.method(SshConnection, "connect", async () => fake());
	for (const seconds of [undefined, 20]) {
		const manager = new HostManager({...config, idleTimeoutSeconds: seconds});
		for (let i = 0; i < 3; i++) await manager.use("alpha", undefined, async () => {});
		t.mock.timers.tick((seconds ?? 420) * 1000 - 1);
		assert(manager.list()[0].connected);
		t.mock.timers.tick(1);
		assert(!manager.list()[0].connected);
	}
});

test("1000 leases and 100 cancelled queue entries drain before differential retirement", async t => {
	const manager = new HostManager({...config,maxConcurrentPerHost:1});
	let count=0;
	t.mock.method(SshConnection,"connect", async ()=> { count++; return fake(); });
	for (let i=0;i<1000;i++) await manager.use("alpha",undefined, async ()=>{});
	assert.equal(count,1);
	let release!:()=>void;
	const hold = new Promise<void>(resolve=>{ release=resolve; });
	const active = manager.use("alpha",undefined,async()=>hold);
	for(let i=0;i<100;i++) {
		const cancel=new AbortController();
		const pending=manager.use("alpha",cancel.signal,async()=>assert.fail());
		cancel.abort();
		await assert.rejects(pending,{name:"AbortError"});
	}
	const waiting = manager.use("alpha",undefined,async()=>assert.fail());
	const check = assert.rejects(waiting,{code:"E_CLOSED"});
	await manager.reload({...config,hosts:["beta"]},()=>{});
	release();
	await Promise.all([active,check]);
	for (let i=0;i<100;i++) await manager.reload({...config,hosts:["beta", "host-"+i]},()=>{});
	manager.retire();
	assert.equal((manager as any).entries.size,0);
	assert.equal((manager as any).slots.size,0);
});

test("a cancelled idle probe does not replay or strand the other caller", async t=>{
	let now=0, calls=0;
	t.mock.method(Date,"now",()=>now);
	let finish!:()=>void;
	const probe=new Promise<void>(resolve=>{finish=resolve;});
	t.mock.method(SshConnection,"connect",async()=>Object.assign(fake(),{checkAlive:()=>probe}));
	const manager=new HostManager(config);
	await manager.use("alpha",undefined,async()=>{});
	now=31000;
	const cancel=new AbortController();
	const first=manager.use("alpha",cancel.signal,async()=>assert.fail());
	const second=manager.use("alpha",undefined,async()=>{calls++;});
	cancel.abort();
	await assert.rejects(first,{name:"AbortError"});
	finish(); await second; manager.retire();
	assert.equal(calls,1);
});
