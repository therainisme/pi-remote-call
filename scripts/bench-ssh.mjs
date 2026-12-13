// Use the same isolated loopback sshd and temporary keys as the transport tests.
import { execFileSync } from "node:child_process";
if (!["darwin", "linux"].includes(process.platform)) throw Error("Requires macOS or Linux with sshd");
execFileSync(process.execPath, ["--test", "dist/test/openssh-e2e.test.js"], {
	stdio: "inherit", env: { ...process.env, PI_REMOTE_CALL_E2E: "1", PI_REMOTE_BENCH: "1" },
});
