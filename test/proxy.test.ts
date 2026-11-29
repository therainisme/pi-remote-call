import assert from "node:assert/strict";
import test from "node:test";
import { expandProxyCommand, parseProxyJumpDestination } from "../src/proxy.ts";
import type { EffectiveSshConfig } from "../src/ssh-config.ts";

test("ProxyJump destinations support aliases, users, ports, and bracketed IPv6", () => {
	assert.deepEqual(parseProxyJumpDestination("bastion"), { host: "bastion" });
	assert.deepEqual(parseProxyJumpDestination("alice@example.com:2222"), { host: "example.com", user: "alice", port: 2222 });
	assert.deepEqual(parseProxyJumpDestination("alice@[2001:db8::1]:2222"), { host: "2001:db8::1", user: "alice", port: 2222 });
	assert.deepEqual(parseProxyJumpDestination("2001:db8::1"), { host: "2001:db8::1" });
	assert.throws(() => parseProxyJumpDestination("host:no"), /Invalid ProxyJump/);
	assert.throws(() => parseProxyJumpDestination("@host"), /Invalid ProxyJump/);
});

test("ProxyCommand expands OpenSSH connection tokens", () => {
	const config: EffectiveSshConfig = {
		alias: "server-a",
		host: "host.example.com",
		port: 2222,
		user: "alice",
		identityFiles: [],
		identitiesOnly: false,
		knownHostsFiles: [],
		proxyCommand: "connector --host %h --port %p --user %r --name %n --percent %%",
	};
	assert.equal(
		expandProxyCommand(config.proxyCommand ?? "", config),
		"connector --host host.example.com --port 2222 --user alice --name server-a --percent %",
	);
});
