import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cwd = mkdtempSync(join(tmpdir(), "pi-remote-call-smoke-"));
const pi = process.env.PI_SMOKE_VERSION || "latest";
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { encoding: "utf8" });
try {
	const source = process.argv[2];
	const filename = source || JSON.parse(npm("pack", "--json", "--pack-destination", cwd))[0].filename;
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true }));
	const config = join(cwd, "hosts.json");
	writeFileSync(config, JSON.stringify({ version: 1, hosts: ["smoke"] }));
	npm("install", "--prefix", cwd, "--no-audit", "--no-fund", "--ignore-scripts", source || join(cwd, filename),
		"@earendil-works/pi-coding-agent@" + pi, "@earendil-works/pi-ai@" + pi);
	execFileSync(process.execPath, ["--input-type=module", "-e",
		`import assert from "node:assert/strict";
		import { join } from "node:path";
		import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
		const cwd = process.cwd();
		const pkg = join(cwd, "node_modules", "pi-remote-call");
		const { extensions, errors } = await discoverAndLoadExtensions([pkg], cwd, join(cwd, "agent"));
		assert.deepEqual(errors, []);
		assert.equal(extensions.length, 1);
		if (process.env.EXPECTED_VERSION) {
			const { readFileSync } = await import("node:fs");
			assert.equal(JSON.parse(readFileSync(join(pkg, "package.json"))).version, process.env.EXPECTED_VERSION);
		}
		const { tools, commands } = extensions[0];
		assert.deepEqual([...tools.keys()].sort(), ["remote_bash", "remote_edit", "remote_hosts", "remote_insert", "remote_read", "remote_read_many", "remote_replace", "remote_replace_match", "remote_write"]);
		assert.ok(commands.has("remote-call"));
		const result = await tools.get("remote_hosts").definition.execute("smoke", { action: "list" });
		assert.deepEqual(result.details.hosts, [{ host: "smoke", connected: false }]);`],
		{ cwd, stdio: "inherit", env: { ...process.env, PI_REMOTE_CALL_CONFIG: config } });
	console.log(filename + " loaded in Pi " + pi);
} finally {
	rmSync(cwd, { recursive: true, force: true });
}
