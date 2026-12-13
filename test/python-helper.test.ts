import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { utimesSync, mkdirSync, existsSync, chmodSync, lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReadTool, DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { generateEditDetails } from "../src/file-tools.ts";
import { AnchorStore, localPage } from "../src/anchors.ts";
import { formatPythonRead } from "../src/python-files.ts";

function findPython(): string | undefined {
	const candidates = [process.env.PI_REMOTE_CALL_PYTHON, "python3", "python"].filter((value): value is string => Boolean(value));
	for (const candidate of candidates) {
		const result = spawnSync(candidate, ["--version"], { encoding: "utf8", windowsHide: true });
		if (result.status === 0) return candidate;
	}
	return undefined;
}

const python = findPython();
const helper = join(process.cwd(), "src", "remote_helper.py");
const pythonOptions = { skip: !python ? "Python 3 is not installed in this local test environment" : false };

function withTempDir<T>(fn: (directory: string) => T): T {
	const directory = mkdtempSync(join(tmpdir(), "pi-remote-call-test-"));
	return fn(directory);
}

function runHelper(request: Record<string, unknown>) {
	const result = spawnSync(python!, [helper, request.requestPath as string], { encoding: "utf8", windowsHide: true });
	assert.equal(result.error, undefined);
	return { status: result.status, envelope: JSON.parse(result.stdout) };
}

function invoke(request: Record<string, unknown>) {
	return withTempDir((directory) => {
		const requestPath = join(directory, "request.json");
		writeFileSync(requestPath, JSON.stringify(request));
		return runHelper({ ...request, requestPath });
	});
}

test("Python helper remote read matches Pi native read output", pythonOptions, async () => {
	await withTempDir(async (directory) => {
		const path = join(directory, "large.txt");
		writeFileSync(path, Array.from({ length: 10_000 }, (_, index) => `line-${index + 1}`).join("\n"));
		for (const [offset, limit] of [[undefined, undefined], [4998, 3], [9999, 20], [1, 0]] as const) {
			const response = invoke({ operation: "read", path, offset, limit });
			assert.equal(response.status, 0, JSON.stringify(response.envelope));
			assert.equal(response.envelope.ok, true);
			const actual = formatPythonRead(path, offset, limit, response.envelope.result);
			const native = await createReadTool("/").execute("call", { path, offset, limit });
			const expected = native.content.find((block) => block.type === "text");
			assert.equal(actual.structuredContent, expected && "text" in expected ? expected.text : "", `offset=${offset}, limit=${limit}`);
		}
	});
});
test("Python helper read matches native Unicode, long-line, and truncation behavior", pythonOptions, async () => {
	await withTempDir(async (directory) => {
		const fixtures = [
			"alpha\r\nβeta\nlast\n",
			"x".repeat(DEFAULT_MAX_BYTES + 1) + "\nnext",
			"short\n" + "y".repeat(DEFAULT_MAX_BYTES + 1) + "\nlast",
		];
		for (let index = 0; index < fixtures.length; index++) {
			const path = join(directory, `fixture-${index}.txt`);
			writeFileSync(path, fixtures[index]);
			const response = invoke({ operation: "read", path });
			assert.equal(response.status, 0, JSON.stringify(response.envelope));
			const actual = formatPythonRead(path, undefined, undefined, response.envelope.result);
			const native = await createReadTool("/").execute("call", { path });
			const expected = native.content.find((block) => block.type === "text");
			assert.equal(actual.structuredContent, expected && "text" in expected ? expected.text : "", `fixture=${index}`);
		}
	});
});

test("Python helper write creates parents and writes UTF-8 content", pythonOptions, () => {
	withTempDir((directory) => {
		const path = join(directory, "nested", "notes.txt");
		const response = invoke({ operation: "write", path, content: "你好\n" });
		assert.equal(response.status, 0, JSON.stringify(response.envelope));
		assert.equal(readFileSync(path, "utf8"), "你好\n");
	});
});


test("Python helper preserves BOM and CRLF while returning diff details", pythonOptions, () => {
	withTempDir((directory) => {
		const path = join(directory, "notes.txt");
		writeFileSync(path, "\uFEFFalpha\r\nbeta\r\ngamma\r\n");
		const response = invoke({ operation: "edit", path, edits: [{ oldText: "beta", newText: "one\ntwo" }] });
		assert.equal(response.status, 0, JSON.stringify(response.envelope));
		assert.equal(readFileSync(path, "utf8"), "\uFEFFalpha\r\none\r\ntwo\r\ngamma\r\n");
		assert.equal(response.envelope.result.details.firstChangedLine, 2);
		assert.match(response.envelope.result.details.patch, /@@/);
		assert.match(response.envelope.result.details.diff, /\+2 one/);
		const expectedDetails = generateEditDetails(path, "alpha\nbeta\ngamma\n", "alpha\none\ntwo\ngamma\n");
		assert.deepEqual(response.envelope.result.details, expectedDetails);
	});
});
test("Python helper matches native multi-hunk edit details", pythonOptions, () => {
	withTempDir((directory) => {
		const path = join(directory, "many.txt");
		const lines = Array.from({ length: 40 }, (_, index) => `line-${index + 1}`);
		writeFileSync(path, lines.join("\n"));
		const edits = [
			{ oldText: "line-2\n", newText: "second\n" },
			{ oldText: "line-35", newText: "thirty-fifth" },
		];
		const response = invoke({ operation: "edit", path, edits });
		assert.equal(response.status, 0, JSON.stringify(response.envelope));
		const updated = lines.map((line) => line === "line-2" ? "second" : line === "line-35" ? "thirty-fifth" : line).join("\n");
		assert.deepEqual(response.envelope.result.details, generateEditDetails(path, lines.join("\n"), updated));
		assert.equal(readFileSync(path, "utf8"), updated);
	});
});


test("Python helper rejects ambiguous edits without modifying the file", pythonOptions, () => {
	withTempDir((directory) => {
		const path = join(directory, "notes.txt");
		writeFileSync(path, "x x");
		const response = invoke({ operation: "edit", path, edits: [{ oldText: "x", newText: "y" }] });
		assert.equal(response.status, 1);
		assert.equal(response.envelope.error.code, "E_EDIT");
		assert.equal(readFileSync(path, "utf8"), "x x");
	});
});

test("Python helper rejects a stale edit before replacing content", pythonOptions, () => {
	withTempDir((directory) => {
		const path = join(directory, "notes.txt");
		writeFileSync(path, "original");
		const source = `
import importlib.util, os, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("helper", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
path = sys.argv[2]
try:
    module.atomic_write(path, b"replacement", "0" * 64, os.stat(path))
except module.HelperError as error:
    print(error.code)
    sys.exit(42)
sys.exit(0)
`;
		const result = spawnSync(python!, ["-c", source, helper, path], { encoding: "utf8", windowsHide: true });
		assert.equal(result.status, 42, result.stderr);
		assert.match(result.stdout, /E_REMOTE_FILE_CHANGED/);
		assert.equal(readFileSync(path, "utf8"), "original");
	});
});

test("Python helper follows symlinks and preserves ordinary file metadata", { skip: !python || process.platform === "win32" }, () => {
	withTempDir((directory) => {
		const target = join(directory, "target.txt");
		const link = join(directory, "link.txt");
		writeFileSync(target, "before");
		chmodSync(target, 0o640);
		symlinkSync(target, link);
		const original = statSync(target);
		const response = invoke({ operation: "edit", path: link, edits: [{ oldText: "before", newText: "after" }] });
		assert.equal(response.status, 0, JSON.stringify(response.envelope));
		assert.equal(lstatSync(link).isSymbolicLink(), true);
		assert.equal(readFileSync(target, "utf8"), "after");
		assert.equal(statSync(target).mode & 0o777, 0o640);
		assert.equal(statSync(target).uid, original.uid);
		assert.equal(statSync(target).gid, original.gid);
	});
});

test("fast read stops after the requested page without reporting a false total", pythonOptions, () => {
	withTempDir(directory => {
		const path = join(directory, "fast.txt");
		writeFileSync(path, "one\ntwo\nthree\nfour\nfive");
		const { result } = invoke({ operation: "read", path, offset: 2, limit: 1, fast: true }).envelope;
		assert.equal(result.content, "two");
		assert.equal(result.partial, true);
		assert.equal(result.totalFileLines, 3);
		const output = formatPythonRead(path, 2, 1, result).structuredContent;
		assert.match(output, /offset=3/);
		assert.doesNotMatch(output, /of 3|1 more/);
	});
});

test("invalid UTF-8 and oversized edits leave the original bytes intact", pythonOptions, () => {
	withTempDir(directory => {
		const path = join(directory, "file");
		for (const [bytes, code] of [[Buffer.from([65, 255]), "E_REMOTE_ENCODING"], [Buffer.alloc(8388609, 65), "E_REMOTE_SIZE"]] as const) {
			writeFileSync(path, bytes);
			const { error } = invoke({ operation: "edit", path, edits: [{ oldText: "A", newText: "B" }] }).envelope;
			assert.equal(error.code, code);
			assert.ok(bytes.equals(readFileSync(path)));
		}
	});
});

test("a competing writer's lock is never stolen or removed", pythonOptions, () => {
	withTempDir(directory => {
		const path = join(directory, "file");
		const lock = join(directory, ".pi-remote-call-" + createHash("sha256").update("file").digest("hex") + ".lock");
		writeFileSync(path, "original");
		writeFileSync(lock, "held");
		const { error } = invoke({ operation: "write", path, content: "bad" }).envelope;
		assert.equal(error.code, "E_REMOTE_FILE_CHANGED");
		assert.equal(readFileSync(lock, "utf8"), "held");
		assert.equal(readFileSync(path, "utf8"), "original");
	});
});

test("reverse tail handles final LF, a huge preceding line, and no trailing LF", pythonOptions, () => {
	withTempDir(dir => {
		const path = join(dir, "log");
		for (const ending of ["", "\n"]) {
			writeFileSync(path, "a".repeat(5_000_000) + "\nsecond\nthird" + ending);
			const { result } = invoke({ operation: "read", path, tail: 2 }).envelope;
			assert.equal(result.content, "second\nthird" + ending);
			const head = invoke({ operation: "read", path, limit: 1 }).envelope.result;
			assert.equal(head.firstLineBytes, 5_000_000);
			assert.equal(head.content, "");
		}
	});
});

test("stdin read accepts a single framed request", pythonOptions, () => {
	withTempDir(dir => {
		const path = join(dir, "file");
		writeFileSync(path, "abc\ndef");
		const input = JSON.stringify({ operation: "read", path, limit: 1 }) + "\n";
		const out = spawnSync(python!, [helper, "-"], { input, encoding: "utf8" });
		const { result } = JSON.parse(out.stdout);
		assert.equal(result.content, "abc");
	});
});

test("Python anchor pages equal TypeScript and patches reject stale revisions", pythonOptions, async () => {
	await withTempDir(async dir => {
		const path = join(dir, "file");
		const bytes = Buffer.from("\ufeff字\r\nsame\r\nsame\r\nlast");
		writeFileSync(path, bytes);
		const store = new AnchorStore();
		for (const offset of [1, 2, 3, 4]) {
			const page = invoke({ operation: "read", anchors: true, path, offset, limit: 2 }).envelope.result;
			assert.deepEqual(page, localPage(bytes, offset, 2));
		}
		const id = store.serve("s", "host", path, 3, localPage(bytes, 3, 1)).slice(0, 5);
		const { patch } = await store.plan("s", "host", { remove_from: id, remove_to: id, text: "新" });
		assert.equal(invoke({ operation: "edit", path, patch }).status, 0);
		assert.equal(readFileSync(path, "utf8"), "\ufeff字\r\nsame\r\n新\r\nlast");
		assert.equal(invoke({ operation: "edit", path, patch }).envelope.error.code, "E_REMOTE_FILE_CHANGED");
	});
});

test("Python recovers only abandoned marked advisory locks", { skip: !python || process.platform === "win32" }, () => {
	withTempDir(dir => {
		const path = join(dir, "file");
		const lock = join(dir, ".pi-remote-call-" + createHash("sha256").update("file").digest("hex") + ".lock");
		writeFileSync(lock, "pi-remote-call:flock:1");
		assert.equal(invoke({ operation: "write", path, content: "new" }).status, 0);
		assert.equal(readFileSync(path, "utf8"), "new");
	});
});

test("cache cleanup skips the running helper and unrelated or corrupted entries", { skip: !python || process.platform === "win32" }, () => {
	withTempDir(dir => {
		const cache = join(dir, "pi-remote-call");
		mkdirSync(cache);
		function fixture(content: string) {
			const path = join(cache, "helper-v1-" + createHash("sha256").update(content).digest("hex") + ".py");
			writeFileSync(path, content);
			utimesSync(path, 1, 1);
			return path;
		}
		const active = fixture(readFileSync(helper,"utf8")), old = fixture("old"), other = fixture("other");
		writeFileSync(other, "mismatched");
		utimesSync(other, 1, 1);
		const out = spawnSync(python!, [active, "-"], { encoding: "utf8", input: JSON.stringify({ operation: "read", cleanCache: true, path: other }) });
		assert.equal(out.status, 0, out.stderr);
		assert(existsSync(active) && existsSync(other) && !existsSync(old));
	});
});

test("adaptive paging honors explicit false and keeps exact counts for small files", pythonOptions, () => {
	withTempDir(dir => {
		const path = join(dir, "page");
		const read = (options: object) => invoke({ operation: "read", path, ...options }).envelope.result;
		writeFileSync(path, "a\nb\n");
		assert.equal(read({limit: 1}).partial, false);
		writeFileSync(path, ("x".repeat(1023) + "\n").repeat(1200));
		assert.equal(read({limit: 1}).partial, true);
		assert.equal(read({limit: 1, fast: false}).totalFileLines, 1201);
		assert.equal(read({}).partial, false);
		writeFileSync(path, ("x".repeat(1023) + "\n").repeat(17000));
		assert.equal(read({}).partial, true);
		assert.equal(read({fast: false}).totalFileLines, 17001);
		assert.equal(read({tail: 2}).partial, false);
	});
});

test("Python rejects a malformed later span before committing any changes", pythonOptions, async () => {
	await withTempDir(async dir => {
		const path = join(dir, "atomic");
		const initial = "\ufeffa\r\n猫\r\nc";
		writeFileSync(path, initial);
		const store = new AnchorStore();
		const ids = store.serve("s", "h", path, 1, localPage(Buffer.from(initial), 1, 10)).split("\n").map(l => l.slice(0,5));
		const plan = await store.plan("s", "h", [0,2].map(i => ({remove_from: ids[i], remove_to: ids[i], text: String(i)})));
		const bad = structuredClone(plan.patch);
		bad.spans[1].start = 0;
		assert.notEqual(invoke({operation:"edit", path, patch:bad}).status, 0);
		assert.equal(readFileSync(path, "utf8"), initial);
		const { result } = invoke({operation:"edit", path, patch:plan.patch}).envelope;
		assert.match(plan.commit(result.hash), /│0[^]*@@ Line 3 @@[^]*│2/);
		assert.equal(readFileSync(path, "utf8"), "\ufeff0\r\n猫\r\n2");
	});
});

test("literal search, exact edit feedback, create-only and inverse patch round trip", pythonOptions, () => {
	withTempDir(dir=>{
		const path=join(dir,"search");
		const original="\ufeff猫\r\nport=42\r\nx\r\nport=9";
		const write={operation:"write",path,createOnly:true,content:original};
		assert.equal(invoke(write).status,0);
		assert.notEqual(invoke({...write,content:"clobber"}).status,0);
		const read={operation:"read",path,match:"port=",context:0,anchors:true};
		const page=invoke({...read,limit:1}).envelope.result;
		assert.equal(page.pages[0].offset,2);
		assert.equal(page.next,4);
		assert.equal(invoke({...read,offset:4}).envelope.result.pages[0].raw,"port=9");
		const edit={operation:"edit",path,feedback:true,returnContext:1,edits:[{oldText:"port=42",newText:"port=12"}]};
		const {page:result,inverse}=invoke(edit).envelope.result;
		assert.match(result.raw,/port=12/);
		assert.equal(invoke({operation:"edit",path,patch:inverse}).status,0);
		assert.equal(readFileSync(path,"utf8"),original);
	});
});

test("log cursor reads only appended UTF-8, detects truncation and replacement", pythonOptions, () => {
	withTempDir(dir=>{
		const path=join(dir,"app.log");
		const read=(log:unknown)=>invoke({operation:"read",path,tail:1,log}).envelope.result;
		writeFileSync(path,"first\nlast\n");
		const a=read(null);
		assert.equal(a.content,"last\n");
		assert.equal(read(a.cursor).content,"");
		writeFileSync(path,"猫\n",{flag:"a"});
		const b=read(a.cursor);
		assert.equal(b.content,"猫\n");
		writeFileSync(path,"new");
		const c=read(b.cursor);
		assert(c.reset); assert.equal(c.content,"new");
		invoke({operation:"write",path,content:"new log"});
		assert(read(c.cursor).reset);
	});
});
