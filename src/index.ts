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
				ctx.ui.notify("Usage: /remote-call [list] | status <alias> | disconnect <alias>", "warning");
		}
	} catch (error) {
		ctx.ui.notify(errorMessage(error), "error");
	}
}

export default function piRemoteCall(pi: ExtensionAPI): void {
	const manager = new HostManager(loadConfig());
	const clearAnchors = registerRemoteTools(pi, manager);
	pi.registerCommand("remote-call", {
		description: "List, check, or disconnect remote-call SSH hosts",
		handler: (args, ctx) => runCommand(args, ctx, manager),
	});
	pi.on("session_shutdown", () => { clearAnchors(); manager.closeAll(); });
}
