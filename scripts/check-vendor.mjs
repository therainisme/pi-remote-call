import { execFileSync } from "node:child_process";
import { readFileSync, appendFileSync } from "node:fs";
const pinned = readFileSync("src/vendor/README.md","utf8").match(/npm (\d+\.\d+\.\d+)/)[1];
const pkg = "pi-hashline-edit-pro";
const npm = (...args) => execFileSync("npm",args,{ encoding:"utf8", timeout:90000 }).trim();
const latest = npm("view",pkg,"version");
if (!/^\d+\.\d+\.\d+$/.test(latest)) throw Error("Unexpected upstream version");
const diff = latest === pinned ? "" : npm("diff","--diff="+pkg+"@"+pinned,"--diff="+pkg+"@"+latest,"--diff-name-only","--ignore-scripts","--",
	"src/hashline","src/line-endings.ts","src/normalize.ts","src/utils.ts","src/constants.ts","LICENSE");
const names = diff.split("\n").filter(line=>/^[a-zA-Z0-9_./-]+$/.test(line));
const report = ["### Hashline vendor: " + pinned + " → " + latest,...names.map(name=>"- " + name)].join("\n");
console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,report+"\n");
if (names.length) console.log("::warning::Upstream Hashline files changed; manual review required. No files updated.");
