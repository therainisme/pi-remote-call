import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { SshConnection } from "../src/transport.ts";
import type { EffectiveSshConfig } from "../src/ssh-config.ts";

const execFileAsync = promisify(execFile);
const enabled = process.env.PI_REMOTE_CALL_E2E === "1" && process.platform === "linux";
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
	await Promise.all([
		generateKey(userKey), generateKey(jumpHostKey), generateKey(secondJumpHostKey), generateKey(targetHostKey), generateKey(caKey),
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

	await t.test("direct SSH preserves output, exit status, and Python file operations", async () => {
		const connection = await SshConnection.connectResolved(targetConfig());
		try {
			connection.facts.home = root;
			await exerciseBash(connection, "target-e2e");
			const remotePath = join(root, "remote-file.txt");
			await connection.runPythonFileOperation({ operation: "write", path: remotePath, content: "alpha\nbeta\n" });
			const result = await connection.runPythonFileOperation({ operation: "read", path: remotePath, offset: 2, limit: 1 }) as { content: string };
			assert.equal(result.content, "beta");
			assert.notEqual(connection.facts.helperCache, "inline");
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

	await t.test("CA-only trust fails explicitly without weakening verification", async () => {
		await assert.rejects(
			SshConnection.connectResolved(targetConfig({ knownHostsFiles: [caKnownHosts] })),
			(error: any) => error.code === "E_UNSUPPORTED_SSH_OPTION" && /handshake/.test(error.message),
		);
	});
});
