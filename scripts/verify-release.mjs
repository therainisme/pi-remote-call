import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const { name, version } = JSON.parse(readFileSync("package.json"));
const spec = name + "@" + version;
const expected = "sha512-" + createHash("sha512").update(readFileSync(name + "-" + version + ".tgz")).digest("base64");
const endpoint = "https://registry.npmjs.org/" + name;
for (let i = 0; i < 30; i++) {
	const response = await fetch(endpoint, { signal: AbortSignal.timeout(10000), headers: { "Cache-Control": "no-cache" } });
	if (response.ok) {
		const data = await response.json();
		const pkg = data.versions[version];
		if (pkg && (pkg.version !== version || pkg.dist.integrity !== expected)) throw new Error("Registry artifact differs from release tarball");
		if (pkg && data["dist-tags"].latest === version) {
			execFileSync(process.execPath, ["scripts/smoke.mjs", spec], { stdio: "inherit", env: {
				...process.env, EXPECTED_VERSION: version, npm_config_prefer_online: "true",
			} });
			console.log("Verified " + spec + " and " + expected);
			process.exit(0);
		}
	}
	await sleep(10000);
}
throw new Error("Registry not yet serving the expected version as latest. Check npm before rerunning this job.");
