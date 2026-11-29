import assert from "node:assert/strict";
import test from "node:test";
import { RemoteCallError } from "../src/errors.ts";
import { isAuthenticationFailure, SshConnection } from "../src/transport.ts";
import type { EffectiveSshConfig } from "../src/ssh-config.ts";

const config: EffectiveSshConfig = {
	alias: "server-a",
	host: "127.0.0.1",
	port: 22,
	user: "alice",
	identityFiles: [],
	identitiesOnly: true,
	knownHostsFiles: [],
};

test("only explicit authentication failures retain the E_AUTH classification", () => {
	assert.equal(isAuthenticationFailure(Object.assign(new Error("All configured authentication methods failed"), { level: "client-authentication" })), true);
	assert.equal(isAuthenticationFailure(new Error("Cannot parse privateKey: unsupported format")), true);
	assert.equal(isAuthenticationFailure(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), false);
	assert.equal(isAuthenticationFailure(Object.assign(new Error("Timed out"), { level: "client-timeout" })), false);
	assert.equal(isAuthenticationFailure(new RemoteCallError("E_CONNECT", "ProxyCommand exited")), false);
});

test("RevokedHostKeys fails before DNS, known-hosts lookup, or authentication", async () => {
	await assert.rejects(
		SshConnection.connectResolved({ ...config, revokedHostKeys: "/secure/revoked.krl" }),
		(error: any) => error.code === "E_UNSUPPORTED_SSH_OPTION" && /before authentication/.test(error.hint),
	);
});
