import assert from "node:assert/strict";
import test from "node:test";
import { AnchorStore, applyPatch, localPage } from "../src/anchors.ts";
import type { SshConnection } from "../src/transport.ts";

function fixture(original: string) {
	const store = new AnchorStore();
	let content = original;
	const conn = {
		facts: { fileMode: "sftp" },
		editOperations: () => ({
			readFile: async () => Buffer.from(content),
			writeFile: async (_: string, updated: string) => { content = updated; },
		}),
	} as unknown as SshConnection;
	function read(offset = 1, limit = 10, host = "a", session = "one", path = "/file") {
		return store.serve(session, host, path, offset, localPage(Buffer.from(content), offset, limit))
			.split("\n").filter(row => row.includes("│")).map(row => row.slice(0, 5));
	}
	return { store, read, content: () => content, change: (v: string) => { content = v; },
		async edit(change: Parameters<AnchorStore["plan"]>[2]) {
			const { path, patch } = await store.plan("one", "a", change);
			await applyPatch(conn, path, patch, new AbortController().signal);
		} };
}

test("identical text in different rows, hosts, files and sessions cannot alias", async () => {
	const f = fixture("same\nsame\nsame\n");
	const ids = f.read();
	assert.equal(new Set(ids).size, 3);
	assert.deepEqual(f.read(2,1), [ids[1]]);
	for (const ref of [f.read(1,1,"b")[0], f.read(1,1,"a","two")[0], f.read(1,1,"a","one","/other")[0]]) {
		await assert.rejects(f.edit({ remove_from: ids[0], remove_to: ref, text: "x" }), /STALE/);
	}
	await f.edit({ remove_from: ids[1], remove_to: ids[1], text: "new" });
	assert.equal(f.content(), "same\nnew\nsame\n");
	await assert.rejects(f.edit({ remove_from: ids[1], remove_to: ids[1], text: "x" }), /STALE/);
});

test("reject holes and changes beyond canonical checksum prefix", async () => {
	const f = fixture("a\n" + "x".repeat(700) + "\nz");
	const [a] = f.read(1, 1), [z] = f.read(3, 1);
	const change = { remove_from: a, remove_to: z, text: "" };
	await assert.rejects(f.edit(change), /STALE/);
	f.read(2, 1);
	f.change(f.content().replace("x\n", "y\n"));
	await assert.rejects(f.edit(change), /STALE/);
	assert.match(f.content(), /y\nz$/);
	assert.notEqual(f.read()[0], a);
});

test("Unicode offsets, CRLF, BOM, and literal dollar signs survive edits", async () => {
	const f = fixture("\ufeff猫\r\nfoo foobar\r\nend");
	const [,id] = f.read();
	await f.edit({ remove_from: id, remove_to: id, text: "$& $&bar\nend" });
	assert.equal(f.content(), "\ufeff猫\r\n$& $&bar\r\nend\r\nend");
	const [last] = f.read(4, 1);
	await f.edit({ remove_from: last, remove_to: last, text: "" });
	assert.equal(f.content(), "\ufeff猫\r\n$& $&bar\r\nend");
});

test("session shutdown invalidates issued anchors, oversized lines are never served partially", async () => {
	const f = fixture("old\n" + "x".repeat(40000));
	const [anchor] = f.read();
	assert.throws(() => f.read(2), /32 KiB/);
	f.store.clear();
	await assert.rejects(f.edit({ remove_from: anchor, remove_to: anchor, text: "new" }), /STALE/);
});

test("confirmed changes rebase later served anchors including Unicode offsets", async () => {
	const f = fixture("old\r\nnext\r\nlast");
	const [first, second, third] = f.read();
	const plan = await f.store.plan("one", "a", { remove_from: first, remove_to: first, text: "長い\n猫" });
	await f.edit({ remove_from: first, remove_to: first, text: "長い\n猫" });
	plan.commit(localPage(Buffer.from(f.content()), 1, 1).hash);
	assert.deepEqual(f.read(3,2), [second, third]);
	await f.edit({ remove_from: third, remove_to: third, text: "tail" });
	assert.equal(f.content(), "長い\r\n猫\r\nnext\r\ntail");
});

test("seeded disjoint anchor changes match an independent byte model and reverse exactly", async () => {
	let seed = 13579;
	const random = (n:number) => (seed = (Math.imul(seed,1664525)+1013904223) >>> 0) % n;
	const store = new AnchorStore();
	const signal = new AbortController().signal;
	let bytes = Buffer.alloc(0);
	const conn = { facts: {fileMode:"sftp"}, editOperations: () => ({
		readFile: async () => bytes, writeFile: async (_:string,v:string) => { bytes=Buffer.from(v); },
	}) } as unknown as SshConnection;
	for (let i=0;i<2000;i++) {
		const ending = random(7)<3 ? "\r\n" : "\n", bom = random(7)<3 ? "\ufeff" : "";
		const suffix = random(7)<3 ? "" : ending;
		const original = Array.from({length:9},(_,n)=>["猫","🍎","$&","abc",""][random(5)]+n);
		const build = (rows:string[])=>Buffer.from(bom + rows.join(ending)+suffix);
		bytes=build(original);
		const ids=store.serve("s","h","p",1,localPage(bytes,1,20)).split("\n").map(l=>l.slice(0,5));
		const expected:string[]=[];
		const edits=[];
		for (let n=0;n<original.length;n++) {
			if (n===0 || (n!==4 && random(7)>3)) {
				const replacement = [[],["新"],["first","last"]][random(3)];
				edits.push({remove_from:ids[n],remove_to:ids[n],text:replacement.join("\n")});
				expected.push(...replacement);
			} else expected.push(original[n]);
		}
		const plan=await store.plan("s","h",edits.reverse());
		const hash=await applyPatch(conn,"p",plan.patch,signal);
		plan.commit(hash);
		assert.deepEqual(bytes,build(expected),"seed case "+i);
		const line = expected.indexOf(original[4])+1;
		assert.equal(store.position("s","h","p",ids[4]).line,line);
		const next=await store.plan("s","h",{remove_from:ids[4],remove_to:ids[4],text:"ok"});
		assert.equal(next.patch.spans[0].start, localPage(bytes,line,1).start);
		await applyPatch(conn,"p",plan.inverse(hash),signal);
		assert.deepEqual(bytes,build(original));
	}
});

test("recent page survives eviction of a sibling page of the same file", () => {
	const bytes=Buffer.from("line\n".repeat(18000));
	const store=new AnchorStore();
	const read=(offset:number)=>store.serve("s","h","p",offset,localPage(bytes,offset,2000)).slice(0,5);
	const a=read(1), b=read(2001);
	for (let i=2;i<8;i++) read(i*2000+1);
	assert.equal(read(1),a);
	read(16001);
	assert.equal(read(1),a);
	assert.notEqual(read(2001),b);
});
