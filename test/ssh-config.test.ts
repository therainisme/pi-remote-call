import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeLocalSshPath, parseSshG, splitSshWords } from "../src/ssh-config.ts";

const sample = `user alice
hostname "host.example.com"
port 2222
identityfile "~/.ssh/id ed25519"
identityfile ~/.ssh/id_rsa
identityagent $SSH_AUTH_SOCK
identitiesonly yes
userknownhostsfile "~/.ssh/known hosts" ~/.ssh/known_hosts2
globalknownhostsfile /etc/ssh/ssh_known_hosts
hostkeyalias verified-example
hostkeyalgorithms ssh-ed25519,rsa-sha2-256
revokedhostkeys none
proxyjump none
proxycommand none
`;

test("parseSshG uses effective OpenSSH values and quoted lists", () => {
	const config = parseSshG("example", sample);
	assert.equal(config.host, "host.example.com");
	assert.equal(config.user, "alice");
	assert.equal(config.port, 2222);
	assert.equal(config.identitiesOnly, true);
	assert.deepEqual(config.identityFiles, [join(homedir(), ".ssh", "id ed25519"), join(homedir(), ".ssh", "id_rsa")]);
	assert.deepEqual(config.knownHostsFiles, [join(homedir(), ".ssh", "known hosts"), join(homedir(), ".ssh", "known_hosts2"), "/etc/ssh/ssh_known_hosts"]);
	assert.equal(config.hostKeyAlias, "verified-example");
	assert.equal(config.proxyJump, undefined);
	assert.equal(config.proxyCommand, undefined);
	assert.deepEqual(config.hostKeyAlgorithms, ["ssh-ed25519", "rsa-sha2-256"]);
	assert.equal(config.revokedHostKeys, undefined);
});

test("splitSshWords handles quoted paths", () => {
	assert.deepEqual(splitSshWords('"one two" \'three four\' five'), ["one two", "three four", "five"]);
});

test("parseSshG retains unsupported proxy settings for an explicit error", () => {
	const config = parseSshG("example", "hostname host.example.com\nuser alice\nport 22\nproxyjump bastion\n");
	assert.equal(config.proxyJump, "bastion");
});

test("parseSshG rejects missing hosts and invalid ports", () => {
	assert.throws(() => parseSshG("bad", "user alice\nport 22\n"), /no hostname/);
	assert.throws(() => parseSshG("bad", "hostname host\nport nope\n"), /Invalid SSH port/);
});

test("parseSshG retains a configured KRL so the transport can fail closed", () => {
	const config = parseSshG("example", "hostname host.example.com\nrevokedhostkeys ~/.ssh/revoked.krl\n");
	assert.equal(config.revokedHostKeys, join(homedir(), ".ssh", "revoked.krl"));
});

test("normalizeLocalSshPath converts MSYS, Cygwin, and Windows OpenSSH paths", () => {
	assert.equal(normalizeLocalSshPath("/c/Users/test/.ssh/known_hosts", "win32"), "C:\\Users\\test\\.ssh\\known_hosts");
	assert.equal(normalizeLocalSshPath("/cygdrive/d/work/key", "win32"), "D:\\work\\key");
	assert.equal(
		normalizeLocalSshPath("__PROGRAMDATA__\\ssh/ssh_known_hosts", "win32", "D:\\ProgramData"),
		"D:\\ProgramData\\ssh\\ssh_known_hosts",
	);
	assert.equal(normalizeLocalSshPath("/home/alice/.ssh/known_hosts", "linux"), "/home/alice/.ssh/known_hosts");
});

test("compression follows OpenSSH per alias and defaults off", () => {
	assert.equal(parseSshG("a", sample).compression, undefined);
	assert.equal(parseSshG("a", sample + "compression yes\n").compression, true);
});
