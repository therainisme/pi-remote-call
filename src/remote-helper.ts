import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";

export const PYTHON_HELPER_PROTOCOL = 1;
export const PYTHON_HELPER_SOURCE = readFileSync(new URL("./remote_helper.py", import.meta.url), "utf8");
export const PYTHON_HELPER_SHA256 = createHash("sha256").update(PYTHON_HELPER_SOURCE).digest("hex");
export const PYTHON_HELPER_BYTES = Buffer.byteLength(PYTHON_HELPER_SOURCE, "utf8");

export function pythonHelperCachePath(home: string): string {
	return posix.join(home, ".pi", "agent", "cache", "pi-remote-call", `helper-v${PYTHON_HELPER_PROTOCOL}-${PYTHON_HELPER_SHA256}.py`);
}

export function helperCacheErrorMessage(stage: string, error: unknown, home: string): string {
	const message = error instanceof Error ? error.message : String(error);
	const withoutHome = home ? message.split(home).join("~") : message;
	const sanitized = withoutHome.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
	return `${stage}: ${sanitized || "unknown error"}`.slice(0, 400);
}
