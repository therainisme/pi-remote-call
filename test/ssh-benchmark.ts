import { delayed } from "./latency.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { SshConnection } from "../src/transport.ts";
import { AnchorStore, readAnchors, applyPatch } from "../src/anchors.ts";
import type { EffectiveSshConfig } from "../src/ssh-config.ts";

// Only the direct loopback benchmark uses ssh2's socket counters. No production
// dependency on private fields; fail explicitly on an incompatible ssh2 version.
function bytes(connection: SshConnection) {
	const socket = (connection.client as unknown as { _sock: Socket })._sock;
	assert(socket && Number.isFinite(socket.bytesRead + socket.bytesWritten), "missing SSH byte counters");
	return socket.bytesRead + socket.bytesWritten;
}

async function measure(name: string, run: (i: number) => Promise<number>) {
	const samples = [], sizes = [];
	const count = process.env.PI_BENCH_QUICK ? 3 : 20;
	for (let i = 0; i < count; i++) {
		const start = performance.now();
		sizes.push(await run(i));
		samples.push(performance.now() - start);
	}
	samples.sort((a,b) => a - b);
	console.log(JSON.stringify({ name, rtt: Number(process.env.PI_BENCH_RTT ?? 0), n: samples.length, p50_ms: +samples[Math.ceil(count*.5)-1].toFixed(2), p95_ms: +samples[Math.ceil(count*.95)-1].toFixed(2),
		mean_wire_bytes: Math.round(sizes.reduce((a,b) => a + b, 0) / sizes.length) }));
}

export async function benchmarkSSH(config: EffectiveSshConfig, root: string) {
	const rtt = Number(process.env.PI_BENCH_RTT ?? 0);
	return delayed(config,rtt,target => runSSH(target,root));
}

async function runSSH(config:EffectiveSshConfig,root:string) {
	await measure("cold", async () => {
		const conn = await SshConnection.connectResolved(config);
		try { return bytes(conn); } finally { conn.close(); }
	});
	const conn = await SshConnection.connectResolved(config);
	try {
		conn.facts.home = root;
		const path = join(root, "benchmark.txt");
		await writeFile(path, "old\n" + "small row\n".repeat(100));
		const command = async () => {
			const r = await conn.exec("true", root, { timeout: 10, onData() {} });
			assert.equal(r.exitCode, 0);
		};
		const read = () => conn.runPythonFileOperation({ operation: "read", path, limit: 10 });
		const warm = (name: string, fn: (i: number) => Promise<unknown>) => measure(name, async i => {
			const before = bytes(conn);
			await fn(i);
			return bytes(conn) - before;
		});
		await read();
		await warm("warm command", command);
		await warm("small read", read);
		const signal = new AbortController().signal;
		const store = new AnchorStore();
		await warm("anchor read + edit", async i => {
			const page = await readAnchors(conn, path, 1, 1, signal);
			const ref = store.serve("bench", config.alias, path, 1, page).slice(0,5);
			const plan = await store.plan("bench", config.alias, { remove_from: ref, remove_to: ref, text: String(i) });
			plan.commit(await conn.mutate(path, "edit", signal, () => applyPatch(conn, path, plan.patch, signal)));
		});
		await warm("4 concurrent commands", () => Promise.all(Array.from({ length: 4 }, command)));
	} finally { conn.close(); }
}
