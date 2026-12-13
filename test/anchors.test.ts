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
	await assert.rejects(f.edit({ anchor: ids[1], direction: "before", text: "x" }), /STALE/);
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

test("Unicode offsets, CRLF, BOM, literal dollar signs and identifier isolation survive edits", async () => {
	const f = fixture("\ufeff猫\r\nfoo foobar\r\nend");
	const [,id] = f.read();
	const match = { replace_from: id, replace_to: id, match: "foo", replacement: "$&" };
	await assert.rejects(f.edit(match), /NOT_ISOLATED/);
	await f.edit({ ...match, allowEmbeddedMatch: true });
	assert.equal(f.content(), "\ufeff猫\r\n$& $&bar\r\nend");
	await f.edit({ anchor: f.read()[2], direction: "after", text: "尾" });
	assert.equal(f.content(), "\ufeff猫\r\n$& $&bar\r\nend\r\n尾");
	const [last] = f.read(4, 1);
	await f.edit({ remove_from: last, remove_to: last, text: "" });
	assert.equal(f.content(), "\ufeff猫\r\n$& $&bar\r\nend");
});

test("session shutdown invalidates issued anchors, oversized lines are never served partially", async () => {
	const f = fixture("old\n" + "x".repeat(40000));
	const [anchor] = f.read();
	assert.throws(() => f.read(2), /32 KiB/);
	f.store.clear();
	await assert.rejects(f.edit({ anchor, direction: "after", text: "new" }), /STALE/);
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
