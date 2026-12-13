import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { RemoteCallError } from "./errors.ts";
import { HostManager } from "./host-manager.ts";
import { registerRemoteTools } from "./tools.ts";

function errorMessage(error: unknown): string {
	if (error instanceof RemoteCallError) return error.toString();
	return error instanceof Error ? error.message : String(error);
}

function formatHosts(manager: HostManager): string {
	return manager.list().map((host) => {
		if (!host.connected) return `${host.host} — disconnected`;
		const cache = host.helperCache ? `, helper: ${host.helperCache}` : "";
		return `${host.host} — ${host.user}@${host.hostname} (${host.platform}, ${host.fileMode}${cache}), home: ${host.home}`;
	}).join("\n");
}

async function runCommand(args: string, ctx: ExtensionCommandContext, manager: HostManager): Promise<void> {
	const [command = "list", host] = args.trim() ? args.trim().split(/\s+/) : [];
	try {
		switch (command) {
			case "list":
				ctx.ui.notify(formatHosts(manager), "info");
				return;
			case "status": {
				if (!host) {
					ctx.ui.notify("Usage: /remote-call status <ssh-alias>", "warning");
					return;
				}
				const status = manager.list().find(entry => entry.host === host);
				ctx.ui.notify(status ? JSON.stringify(status, null, 2) : "Unknown host: " + host, status ? "info" : "warning");
				return;
			}
			case "disconnect":
				if (!host) {
					ctx.ui.notify("Usage: /remote-call disconnect <ssh-alias>", "warning");
					return;
				}
				ctx.ui.notify(manager.close(host) ? `Disconnected: ${host}` : `Not connected: ${host}`, "info");
				return;
			default:
				ctx.ui.notify("Usage: /remote-call [list] | reload | status <alias> | disconnect <alias>", "warning");
		}
	} catch (error) {
		ctx.ui.notify(errorMessage(error), "error");
	}
}

export default function piRemoteCall(pi: ExtensionAPI): void {
	let manager = new HostManager(loadConfig());
	let clearAnchors = registerRemoteTools(pi, manager);
	pi.registerCommand("remote-call", {
		description: "List, check, disconnect or reload remote-call SSH hosts",
		handler: async (args, ctx) => {
			if (args.trim() !== "reload") return runCommand(args, ctx, manager);
			try {
				const next = new HostManager(loadConfig());
				const clearNext = registerRemoteTools(pi, next);
				manager.retire();
				clearAnchors();
				manager = next;
				clearAnchors = clearNext;
				ctx.ui.notify("Reloaded: " + manager.config.hosts.join(", "), "info");
			} catch (error) {
				ctx.ui.notify(errorMessage(error), "error");
			}
		},
	});
	pi.on("session_shutdown", () => { clearAnchors(); manager.retire(); });
}
