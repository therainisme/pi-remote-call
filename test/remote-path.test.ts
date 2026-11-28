import assert from "node:assert/strict";
import test from "node:test";
import { remoteCommandScript, resolveRemotePath, shellQuote } from "../src/remote-path.ts";

test("remote paths default to home and support per-call cwd", () => {
	assert.equal(resolveRemotePath("/home/alice", "notes/todo.md"), "/home/alice/notes/todo.md");
	assert.equal(resolveRemotePath("/home/alice", "todo.md", "~/work"), "/home/alice/work/todo.md");
	assert.equal(resolveRemotePath("/home/alice", "../shared/a.txt", "/srv/app"), "/srv/shared/a.txt");
	assert.equal(resolveRemotePath("/home/alice", "~/a.txt", "/srv/app"), "/home/alice/a.txt");
	assert.equal(resolveRemotePath("/home/alice", "/etc/hosts", "/srv/app"), "/etc/hosts");
});

test("remote paths preserve legal whitespace and @ prefixes", () => {
	assert.equal(resolveRemotePath("/home/alice", " @file "), "/home/alice/ @file ");
	assert.equal(resolveRemotePath("/home/alice", "@file"), "/home/alice/@file");
});

test("shellQuote passes quotes, newlines, and substitutions as literal data", () => {
	const value = "a'b\n$(touch should-not-run)";
	const quoted = shellQuote(value);
	assert.equal(quoted, `'a'"'"'b\n$(touch should-not-run)'`);
	const script = remoteCommandScript("printf ok", "/tmp/a path");
	assert.equal(script, "cd -- '/tmp/a path' || exit $?\nprintf ok");
});
