import assert from "node:assert/strict";
import test from "node:test";
import { parseKnownHosts, selectServerHostKeyAlgorithms, verifyKnownHostKey } from "../src/host-key.ts";
import type { EffectiveSshConfig } from "../src/ssh-config.ts";

const config: EffectiveSshConfig = {
	alias: "example",
	host: "host.example.com",
	port: 22,
	user: "alice",
	identityFiles: [],
	identitiesOnly: false,
	knownHostsFiles: [],
};
const key = Buffer.from("ssh-key-material");

test("parseKnownHosts reads plain, hashed, and revoked entries", () => {
	const encoded = key.toString("base64");
	const entries = parseKnownHosts(`host.example.com ssh-ed25519 ${encoded}\n|1|hashed ssh-ed25519 ${encoded}\n@revoked old ssh-ed25519 Tm90S2V5\n# comment\n`);
	assert.equal(entries.length, 3);
	assert.equal(entries[2].revoked, true);
});

test("verifyKnownHostKey accepts a matching non-revoked key", () => {
	const entries = [{ key: key.toString("base64"), revoked: false }];
	assert.doesNotThrow(() => verifyKnownHostKey(config, entries, key));
});

test("verifyKnownHostKey distinguishes unknown, changed, and revoked keys", () => {
	assert.throws(() => verifyKnownHostKey(config, [], key), (error: any) => error.code === "E_HOST_KEY_UNKNOWN");
	assert.throws(
		() => verifyKnownHostKey(config, [{ key: Buffer.from("other").toString("base64"), revoked: false }], key),
		(error: any) => error.code === "E_HOST_KEY_CHANGED",
	);
	assert.throws(
		() => verifyKnownHostKey(config, [{ key: key.toString("base64"), revoked: true }], key),
		(error: any) => error.code === "E_HOST_KEY_CHANGED" && /revoked/.test(error.message),
	);
});

test("a revoked marker wins regardless of known_hosts order", () => {
	const entries = [
		{ key: key.toString("base64"), revoked: false },
		{ key: key.toString("base64"), revoked: true },
	];
	assert.throws(() => verifyKnownHostKey(config, entries, key), /revoked/);
});

test("CA entries fail explicitly instead of being treated as plain host keys", () => {
	const entries = parseKnownHosts(`@cert-authority *.example.com ssh-ed25519 ${key.toString("base64")}\n`);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].certAuthority, true);
	assert.throws(
		() => verifyKnownHostKey(config, entries, key),
		(error: any) => error.code === "E_UNSUPPORTED_SSH_OPTION" && /handshake/.test(error.message),
	);
});

test("host key algorithm selection preserves OpenSSH policy and order", () => {
	assert.deepEqual(
		selectServerHostKeyAlgorithms({ ...config, hostKeyAlgorithms: ["ssh-ed25519", "rsa-sha2-256"] }),
		["ssh-ed25519", "rsa-sha2-256"],
	);
	assert.deepEqual(
		selectServerHostKeyAlgorithms({ ...config, hostKeyAlgorithms: ["ssh-rsa", "unsupported", "ssh-rsa", "ssh-ed25519"] }),
		["ssh-rsa", "ssh-ed25519"],
	);
	assert.equal(selectServerHostKeyAlgorithms(config), undefined);
});

test("host key algorithm selection rejects a configuration with no usable transport algorithm", () => {
	assert.throws(
		() => selectServerHostKeyAlgorithms({ ...config, hostKeyAlgorithms: ["ssh-ed25519-cert-v01@openssh.com"] }),
		(error: any) => error.code === "E_UNSUPPORTED_SSH_OPTION" && /None of the HostKeyAlgorithms/.test(error.message),
	);
});
