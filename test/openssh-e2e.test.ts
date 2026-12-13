import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { symlink, lstat, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { transfer, transferTree } from "../src/transfer.ts";
import { benchmarkSSH } from "./ssh-benchmark.ts";
import { SshConnection } from "../src/transport.ts";
import type { EffectiveSshConfig } from "../src/ssh-config.ts";
import { pythonHelperCachePath } from "../src/remote-helper.ts";
import { shellQuote } from "../src/remote-path.ts";
import { ConnectionDiagnosticLog } from "../src/diagnostics.ts";

const execFileAsync = promisify(execFile);
const enabled = process.env.PI_REMOTE_CALL_E2E === "1" && ["linux", "darwin"].includes(process.platform);
const sshd = process.env.PI_REMOTE_CALL_SSHD ?? "/usr/sbin/sshd";

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
	const address = server.address();
	assert(address && typeof address === "object");
	const port = address.port;
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	return port;
}

async function waitForPort(port: number, process: ChildProcess, stderr: () => string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (process.exitCode !== null) throw new Error(`sshd exited before listening: ${stderr()}`);
		const connected = await new Promise<boolean>((resolve) => {
			const socket = createConnection({ host: "127.0.0.1", port });
			socket.once("connect", () => {
				socket.destroy();
				resolve(true);
			});
			socket.once("error", () => resolve(false));
		});
		if (connected) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`sshd did not listen on ${port}: ${stderr()}`);
}

async function startSshd(root: string, name: string, port: number, hostKey: string, authorizedKeys: string, certificate?: string): Promise<ChildProcess> {
	const configPath = join(root, `${name}.conf`);
	const lines = [
		`Port ${port}`,
		"ListenAddress 127.0.0.1",
		`HostKey ${hostKey}`,
		...(certificate ? [`HostCertificate ${certificate}`] : []),
		`AuthorizedKeysFile ${authorizedKeys}`,
		"AllowTcpForwarding yes",
		"PasswordAuthentication no",
		"KbdInteractiveAuthentication no",
		"ChallengeResponseAuthentication no",
		"UsePAM no",
		"PermitRootLogin no",
		`AllowUsers ${userInfo().username}`,
		"Subsystem sftp internal-sftp",
		`PidFile ${join(root, `${name}.pid`)}`,
		"LogLevel VERBOSE",
		"",
	];
	await writeFile(configPath, lines.join("\n"), { mode: 0o600 });
	const child = spawn(sshd, ["-D", "-e", "-f", configPath], { stdio: ["ignore", "ignore", "pipe"] });
	let diagnostic = "";
	child.stderr?.on("data", (data) => {
		const text = data.toString("utf8");
		diagnostic += text;
		for (const line of text.trimEnd().split(/\r?\n/)) console.log(`# sshd ${name}: ${line}`);
	});
	await waitForPort(port, child, () => diagnostic);
	return child;
}

async function generateKey(path: string): Promise<void> {
	await execFileAsync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
}

async function waitForFile(path: string): Promise<string> {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		try {
			return await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
	throw new Error(`Timed out waiting for ${path}`);
}
async function exerciseBash(connection: SshConnection, expected: string): Promise<void> {
	let output = "";
	const result = await connection.bashOperations().exec("printf stdout; printf stderr >&2; exit 7", connection.facts.home, {
		onData: (data) => (output += data.toString("utf8")),
		timeout: 10,
	});
	assert.equal(result.exitCode, 7);
	assert.equal(output, "stdoutstderr");
	assert.equal(output.includes("pi-remote-call-exit-"), false);
	assert.equal(expected, connection.facts.alias);
}

async function usePythonFault(connection: SshConnection, root: string, name: string, source: string): Promise<void> {
	const python = connection.facts.python;
	assert(python);
	const realPython = python.path;
	const faultDirectory = join(root, `${name}-fault`);
	await mkdir(faultDirectory, { recursive: true });
	await writeFile(join(faultDirectory, "sitecustomize.py"), source, { mode: 0o600 });
	const wrapper = join(root, `${name}-python.sh`);
	await writeFile(wrapper, `#!/bin/sh\nexport PYTHONPATH=${shellQuote(faultDirectory)}\nexec ${shellQuote(realPython)} "$@"\n`, { mode: 0o700 });
	python.path = wrapper;
}

function isUnknownFileOutcome(error: any): boolean {
	return error.code === "E_REMOTE_FILE_UNKNOWN"
		&& error.outcome === "unknown"
		&& /Inspect the target file/.test(error.hint);
}

test("OpenSSH direct, jump, proxy-command, files, and CA diagnostics", { skip: !enabled }, async (t) => {
	const root = await mkdtemp(join(userInfo().homedir, ".pi-remote-call-openssh-"));
	await chmod(root, 0o700);
	const processes: ChildProcess[] = [];
	t.after(async () => {
		for (const process of processes) process.kill();
		await rm(root, { recursive: true, force: true });
	});

	const userKey = join(root, "user-key");
	const jumpHostKey = join(root, "jump-host-key");
	const targetHostKey = join(root, "target-host-key");
	const secondJumpHostKey = join(root, "second-jump-host-key");
	const caKey = join(root, "ca-key");
	const rejectedKey = join(root, "rejected-key");
	await Promise.all([
		generateKey(userKey), generateKey(rejectedKey), generateKey(jumpHostKey), generateKey(secondJumpHostKey), generateKey(targetHostKey), generateKey(caKey),
	]);
	await execFileAsync("ssh-keygen", [
		"-q", "-s", caKey, "-I", "target-e2e", "-h", "-n", "127.0.0.1", "-V", "-1h:+1h", `${targetHostKey}.pub`,
	]);
	const authorizedKeys = join(root, "authorized_keys");
	await writeFile(authorizedKeys, await readFile(`${userKey}.pub`), { mode: 0o600 });
	const jumpPort = await freePort();
	let secondJumpPort = await freePort();
	while (secondJumpPort === jumpPort) secondJumpPort = await freePort();
	let targetPort = await freePort();
	while (targetPort === jumpPort || targetPort === secondJumpPort) targetPort = await freePort();
	processes.push(await startSshd(root, "jump", jumpPort, jumpHostKey, authorizedKeys));
	processes.push(await startSshd(root, "second-jump", secondJumpPort, secondJumpHostKey, authorizedKeys));
	processes.push(await startSshd(root, "target", targetPort, targetHostKey, authorizedKeys, `${targetHostKey}-cert.pub`));

	const jumpPublic = (await readFile(`${jumpHostKey}.pub`, "utf8")).trim();
	const targetPublic = (await readFile(`${targetHostKey}.pub`, "utf8")).trim();
	const secondJumpPublic = (await readFile(`${secondJumpHostKey}.pub`, "utf8")).trim();
	const caPublic = (await readFile(`${caKey}.pub`, "utf8")).trim();
	const knownHosts = join(root, "known_hosts");
	await writeFile(knownHosts, [
		`[127.0.0.1]:${jumpPort} ${jumpPublic}`,
		`[127.0.0.1]:${secondJumpPort} ${secondJumpPublic}`,
		`[127.0.0.1]:${targetPort} ${targetPublic}`,
		"",
	].join("\n"), { mode: 0o600 });
	const caKnownHosts = join(root, "ca_known_hosts");
	await writeFile(caKnownHosts, `@cert-authority [127.0.0.1]:${targetPort} ${caPublic}\n`, { mode: 0o600 });

	const targetConfig = (overrides: Partial<EffectiveSshConfig> = {}): EffectiveSshConfig => ({
		alias: "target-e2e",
		host: "127.0.0.1",
		port: targetPort,
		user: userInfo().username,
		identityFiles: [userKey],
		identitiesOnly: true,
		knownHostsFiles: [knownHosts],
		hostKeyAlgorithms: ["ssh-ed25519"],
		...overrides,
	});
	const jumpConfig: EffectiveSshConfig = {
		alias: "jump-e2e",
		host: "127.0.0.1",
		port: jumpPort,
		user: userInfo().username,
		identityFiles: [userKey],
		identitiesOnly: true,
		knownHostsFiles: [knownHosts],
		hostKeyAlgorithms: ["ssh-ed25519"],
	};
	const secondJumpConfig: EffectiveSshConfig = {
		...jumpConfig,
		alias: "second-jump-e2e",
		port: secondJumpPort,
		// The explicit jump list must reach this hop through the first jump,
		// rather than opening this deliberately unusable local ProxyCommand.
		proxyCommand: "exit 97",
	};
	const resolver = async (specification: string) => {
		if (specification === "jump-e2e") return jumpConfig;
		assert.equal(specification, "second-jump-e2e");
		return secondJumpConfig;
	};

	if (process.env.PI_REMOTE_BENCH === "1") {
		await benchmarkSSH(targetConfig(), root);
		return;
	}

	await t.test("direct SSH preserves output, exit status, and Python file operations", async () => {
		const diagnostics = new ConnectionDiagnosticLog();
		const connection = await SshConnection.connectResolved(targetConfig(), undefined, diagnostics.observe);
		try {
			connection.facts.home = root;
			await exerciseBash(connection, "target-e2e");
			assert.equal(connection.facts.platform, process.platform === "darwin" ? "Darwin" : "Linux");
			const remotePath = join(root, "remote-file.txt");
			await connection.runPythonFileOperation({ operation: "write", path: remotePath, content: "alpha\nbeta\n" });
			const result = await connection.runPythonFileOperation({ operation: "read", path: remotePath, offset: 2, limit: 1 }) as { content: string };
			assert.equal(result.content, "beta");
			assert.notEqual(connection.facts.helperCache, "inline");
			assert.equal(diagnostics.checks("target-e2e").bash, true);
			assert.equal(diagnostics.stages.find((event) => event.stage === "transport")?.transport, "direct");
		} finally {
			connection.close();
		}
	});

	if (process.platform === "darwin") await t.test("Darwin Python writes preserve xattrs and permissions", async () => {
		const connection = await SshConnection.connectResolved(targetConfig());
		try {
			connection.facts.home = root;
			const path = join(root, "mac-meta");
			await writeFile(path, "old", { mode: 0o640 });
			await execFileAsync("/usr/bin/xattr", ["-w", "org.pi.test", "preserved", path]);
			await connection.runPythonFileOperation({ operation: "write", path, content: "new" });
			assert.equal((await execFileAsync("/usr/bin/xattr", ["-p", "org.pi.test", path])).stdout.trim(), "preserved");
			assert.equal((await lstat(path)).mode & 0o777, 0o640);
			assert.equal(await readFile(path, "utf8"), "new");
		} finally { connection.close(); }
	});

	await t.test("large Bash frames and binary push/pull, including existing destination refusal", async () => {
		const conn = await SshConnection.connectResolved(targetConfig());
		try {
			let output = "";
			const result = await conn.exec("#" + "猫".repeat(60000) + "\nprintf ok", root, {timeout:15,onData:b=>{output+=b.toString();}});
			assert.equal(result.exitCode,0);
			assert.equal(output,"ok");
			const src = join(root,"binary-source"), dst = join(root,"binary-remote"), copy = join(root,"binary-local");
			const data = Buffer.alloc(300000,0xff); data[0]=0;
			await writeFile(src,data);
			const run = (push:boolean, local:string) => transfer(conn.sftp,push,local,dst,()=>{},AbortSignal.timeout(15000));
			assert.equal(await run(true,src),data.length);
			assert.equal(await run(false,copy),data.length);
			assert.deepEqual(await readFile(copy),data);
			await writeFile(src,"changed");
			await assert.rejects(run(true,src));
			await assert.rejects(run(false,copy));
			assert.deepEqual(await readFile(dst),data);
			const from=join(root,"tree-in"), remote=join(root,"tree-remote"), to=join(root,"tree-out");
			await mkdir(join(from,"sub"),{recursive:true});
			await writeFile(join(from,"sub","item"),data);
			const signal=AbortSignal.timeout(15000);
			await transferTree(conn.sftp,true,from,remote,()=>{},signal);
			await transferTree(conn.sftp,false,to,remote,()=>{},signal);
			assert.deepEqual(await readFile(join(to,"sub","item")),data);
			await assert.rejects(transferTree(conn.sftp,false,to,remote,()=>{},signal));
		} finally { conn.close(); }
	});
	await t.test("SSH compression, streamed requests and file fallback preserve bytes", async () => {
		const connection = await SshConnection.connectResolved(targetConfig({ compression: true }));
		try {
			connection.facts.home = root;
			const path = join(root, "stdin-remote.txt");
			for (const n of [10, 40000]) {
				const content = "quote \" $() 界\n".repeat(n);
				await connection.runPythonFileOperation({ operation: "write", path, content });
				assert.equal(await readFile(path, "utf8"), content);
			}
		} finally { connection.close(); }
	});
	await t.test("SFTP rejects symlinks and stale edits, and coordinates locks with Python", async () => {
		const connection = await SshConnection.connectResolved(targetConfig());
		try {
			connection.facts.home = root;
			const path = join(root, "guarded.txt");
			const link = join(root, "guarded-link.txt");
			const writer = connection.writeOperations();
			await writer.writeFile(path, "old");
			await symlink(path, link);
			await assert.rejects(writer.writeFile(link, "bad"), { code: "E_REMOTE_METADATA" });
			assert.ok((await lstat(link)).isSymbolicLink());
			const editor = connection.editOperations();
			await editor.readFile(path);
			await writeFile(path, "new");
			await assert.rejects(editor.writeFile(path, "stale"), { code: "E_REMOTE_FILE_CHANGED" });
			connection.facts.fileMode = "sftp";
			await connection.mutate(path, "edit", new AbortController().signal, async () => {
				await assert.rejects(connection.runPythonFileOperation({ operation: "write", path, content: "bad" }), { code: "E_REMOTE_FILE_CHANGED" });
			});
			assert.equal(await readFile(path, "utf8"), "new");
			await writer.writeFile(path, "final");
			assert.equal(await readFile(path, "utf8"), "final");
		} finally {
			connection.close();
		}
	});

	await t.test("a corrupted helper cache is reinstalled and verified on a new connection", async () => {
		await writeFile(pythonHelperCachePath(root), "corrupted", { mode: 0o600 });
		const connection = await SshConnection.connectResolved(targetConfig());
		try {
			connection.facts.home = root;
			const result = await connection.runPythonFileOperation({ operation: "read", path: join(root, "remote-file.txt"), offset: 1, limit: 1 }) as { content: string };
			assert.equal(result.content, "alpha");
			assert.equal(connection.facts.helperCache, "installed");
			assert.equal(connection.facts.helperCacheError, undefined);
		} finally {
			connection.close();
		}
	});

	await t.test("cache fallback reports a diagnostic while the inline helper still completes", async () => {
		const fallbackHome = join(root, "fallback-home");
		const cacheParent = join(fallbackHome, ".pi", "agent", "cache");
		await mkdir(cacheParent, { recursive: true });
		await writeFile(join(cacheParent, "pi-remote-call"), "not a directory", { mode: 0o600 });
		const connection = await SshConnection.connectResolved(targetConfig());
		try {
			connection.facts.home = fallbackHome;
			const target = join(root, "inline-file.txt");
			await connection.runPythonFileOperation({ operation: "write", path: target, content: "inline works\n" });
			assert.equal(connection.facts.helperCache, "inline");
			assert.match(connection.facts.helperCacheError ?? "", /create cache directory/);
			assert.equal(await readFile(target, "utf8"), "inline works\n");
		} finally {
			connection.close();
		}
	});

	await t.test("an injected fsync failure preserves the original file without replay", async () => {
		const connection = await SshConnection.connectResolved(targetConfig());
		try {
			connection.facts.home = root;
			const target = join(root, "fsync-target.txt");
			await connection.runPythonFileOperation({ operation: "write", path: target, content: "before\n" });
			const python = connection.facts.python!;
			const realPython = python.path;
			const faultDirectory = join(root, "fsync-fault");
			await mkdir(faultDirectory, { recursive: true });
			await writeFile(join(faultDirectory, "sitecustomize.py"), "import os\ndef fail_fsync(fd):\n    raise OSError(28, 'injected fsync failure')\nos.fsync = fail_fsync\n", { mode: 0o600 });
			const wrapper = join(root, "python-no-fsync.sh");
			await writeFile(wrapper, `#!/bin/sh\nexport PYTHONPATH=${shellQuote(faultDirectory)}\nexec ${shellQuote(realPython)} "$@"\n`, { mode: 0o700 });
			python.path = wrapper;
			await assert.rejects(
				connection.runPythonFileOperation({ operation: "write", path: target, content: "after\n" }),
				/injected fsync failure/,
			);
			assert.equal(await readFile(target, "utf8"), "before\n");
		} finally {
			connection.close();
		}
	});

	await t.test("SSH loss on either side of atomic rename reports an unknown write outcome", { timeout: 30000, skip: process.platform !== "linux" }, async () => {
		for (const mode of ["before", "after"] as const) {
			const port = await freePort();
			processes.push(await startSshd(root, `disconnect-${mode}`, port, targetHostKey, authorizedKeys));
			const faultKnownHosts = join(root, `disconnect-${mode}-known-hosts`);
			await writeFile(faultKnownHosts, `[127.0.0.1]:${port} ${targetPublic}\n`, { mode: 0o600 });
			const connection = await SshConnection.connectResolved(targetConfig({ port, knownHostsFiles: [faultKnownHosts] }));
			try {
				connection.facts.home = root;
				const target = join(root, `disconnect-${mode}.txt`);
				await writeFile(target, "before\n");
				await usePythonFault(connection, root, `disconnect-${mode}`, `import os
import signal

_real_replace = os.replace

def _parent(pid):
    with open("/proc/%d/stat" % pid, "r") as source:
        data = source.read()
    return int(data[data.rfind(") ") + 2:].split()[1])

def _kill_session():
    pid = os.getpid()
    for _ in range(8):
        pid = _parent(pid)
        with open("/proc/%d/comm" % pid, "r") as source:
            name = source.read().strip()
        if name == "sshd":
            os.kill(pid, signal.SIGKILL)
            return
    raise RuntimeError("Could not find the OpenSSH session")

def _replace(source, target):
    if ${mode === "after" ? "True" : "False"}:
        _real_replace(source, target)
    _kill_session()
    os._exit(90)

os.replace = _replace
`);
				await assert.rejects(
					connection.runPythonFileOperation({ operation: "write", path: target, content: "after\n" }),
					isUnknownFileOutcome,
				);
				assert.equal(await readFile(target, "utf8"), mode === "after" ? "after\n" : "before\n");
			} finally {
				connection.close();
			}
		}
	});

	await t.test("cancelling on either side of atomic rename reports an unknown write outcome", async () => {
		for (const mode of ["before", "after"] as const) {
			const connection = await SshConnection.connectResolved(targetConfig());
			const controller = new AbortController();
			let pending: Promise<unknown> | undefined;
			try {
				connection.facts.home = root;
				const target = join(root, `cancel-write-${mode}.txt`);
				const marker = join(root, `cancel-write-${mode}.ready`);
				await writeFile(target, "before\n");
				await usePythonFault(connection, root, `cancel-write-${mode}`, `import os
import time

_real_replace = os.replace

def _replace(source, target):
    if ${mode === "after" ? "True" : "False"}:
        _real_replace(source, target)
    with open(${JSON.stringify(marker)}, "w") as output:
        output.write("ready")
    time.sleep(30)

os.replace = _replace
`);
				pending = connection.runPythonFileOperation({ operation: "write", path: target, content: "after\n" }, controller.signal);
				await waitForFile(marker);
				controller.abort();
				await assert.rejects(pending, isUnknownFileOutcome);
				assert.equal(await readFile(target, "utf8"), mode === "after" ? "after\n" : "before\n");
			} finally {
				controller.abort();
				await pending?.catch(() => undefined);
				connection.close();
			}
		}
	});

	await t.test("cancellation through a real channel kills the remote process group", async () => {
		const connection = await SshConnection.connectResolved(targetConfig());
		const controller = new AbortController();
		const pidPath = join(root, "cancel.pid");
		const pending = connection.bashOperations().exec(
			`printf '%s\\n' "$$" > ${shellQuote(pidPath)}; exec sleep 30`,
			root,
			{ onData: () => undefined, signal: controller.signal, timeout: 15 },
		);
		try {
			const pid = (await waitForFile(pidPath)).trim();
			assert.match(pid, /^[0-9]+$/);
			controller.abort();
			await assert.rejects(pending, /aborted/i);
			const check = await connection.bashOperations().exec(
				`if kill -0 ${pid} 2>/dev/null; then exit 1; fi`,
				root,
				{ onData: () => undefined, timeout: 5 },
			);
			assert.equal(check.exitCode, 0);
		} finally {
			controller.abort();
			await pending.catch(() => undefined);
			connection.close();
		}
	});

	await t.test("killing one OpenSSH session without status or marker reports an unknown outcome", async () => {
		const connection = await SshConnection.connectResolved(targetConfig());
		try {
			await assert.rejects(
				connection.bashOperations().exec(
					`set -- $(ps -o ppid= -p "$PPID")
[ "$#" -eq 1 ] || exit 90
case "$1" in (*[!0-9]*|'') exit 91;; esac
kill -KILL "$1"`,
					root,
					{ onData: () => undefined, timeout: 10 },
				),
				(error: any) => error.code === "E_DISCONNECTED" && /unknown|exit status/.test(error.message),
			);
		} finally {
			connection.close();
		}
	});

	await t.test("ProxyJump carries a fully verified target connection", async () => {
		const connection = await SshConnection.connectResolved(targetConfig({ proxyJump: "jump-e2e" }), resolver);
		try {
			assert.equal(connection.parentClients.length, 1);
			await exerciseBash(connection, "target-e2e");
		} finally {
			connection.close();
		}
	});

	await t.test("comma-separated ProxyJump uses each preceding hop", async () => {
		const connection = await SshConnection.connectResolved(
			targetConfig({ proxyJump: "jump-e2e,second-jump-e2e" }),
			resolver,
		);
		try {
			assert.equal(connection.parentClients.length, 2);
			await exerciseBash(connection, "target-e2e");
		} finally {
			connection.close();
		}
	});

	await t.test("ProxyCommand carries a fully verified target connection", async () => {
		const proxyScript = join(root, "tcp-proxy.mjs");
		await writeFile(proxyScript, `import { createConnection } from "node:net";
const socket = createConnection({ host: process.argv[2], port: Number(process.argv[3]) });
socket.once("connect", () => { process.stdin.pipe(socket); socket.pipe(process.stdout); });
socket.once("error", (error) => { console.error(error.message); process.exitCode = 1; });
`);
		const proxyCommand = `${JSON.stringify(process.execPath)} ${JSON.stringify(proxyScript)} %h %p`;
		const connection = await SshConnection.connectResolved(targetConfig({ proxyCommand }));
		try {
			await exerciseBash(connection, "target-e2e");
		} finally {
			connection.close();
		}
	});

	await t.test("network, proxy, and authentication failures retain distinct diagnostics", async () => {
		const unusedPort = await freePort();
		const networkKnownHosts = join(root, "network_known_hosts");
		await writeFile(networkKnownHosts, `[127.0.0.1]:${unusedPort} ${targetPublic}\n`, { mode: 0o600 });
		await assert.rejects(
			SshConnection.connectResolved(targetConfig({ port: unusedPort, knownHostsFiles: [networkKnownHosts] })),
			(error: any) => error.code === "E_CONNECT" && !/authentication failed/.test(error.message),
		);
		await assert.rejects(
			SshConnection.connectResolved(targetConfig({ proxyCommand: "exit 97" })),
			(error: any) => error.code === "E_CONNECT" && /ProxyCommand/.test(error.message),
		);
		await assert.rejects(
			SshConnection.connectResolved(targetConfig({ identityFiles: [rejectedKey] })),
			(error: any) => error.code === "E_AUTH" && /authentication failed/.test(error.message),
		);
	});

	await t.test("RevokedHostKeys refuses the target before attempting a connection", async () => {
		await assert.rejects(
			SshConnection.connectResolved(targetConfig({ revokedHostKeys: join(root, "revoked.krl") })),
			(error: any) => error.code === "E_UNSUPPORTED_SSH_OPTION" && /cannot enforce/.test(error.message),
		);
	});

	await t.test("CA-only trust fails explicitly without weakening verification", async () => {
		await assert.rejects(
			SshConnection.connectResolved(targetConfig({ knownHostsFiles: [caKnownHosts] })),
			(error: any) => error.code === "E_UNSUPPORTED_SSH_OPTION" && /handshake/.test(error.message),
		);
	});
});
