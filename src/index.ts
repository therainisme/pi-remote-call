import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";
import { RemoteCallError } from "./errors.ts";
import { HostManager } from "./host-manager.ts";
import { SessionState } from "./session.ts";
import { transferCommand } from "./transfer.ts";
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
	const manager = new HostManager(loadConfig());
	const state = new SessionState();
	registerRemoteTools(pi,manager,state);
	pi.registerCommand("remote-call", {
		description: "SSH list, status, disconnect, reload, undo, push or pull",
		handler: async (args, ctx) => {
			try {
				const [action,host] = args.trim().split(/\s+/);
				if (action === "push" || action === "pull") return await transferCommand(args,ctx,manager);
				if (action === "undo") {
					if (!ctx.hasUI || !host) throw new Error("Interactive usage: /remote-call undo <host>");
					const entry = state.last(host,ctx.sessionManager.getSessionId());
					if (!await ctx.ui.confirm("Undo last edit?",JSON.stringify([host,entry.path]))) return;
					await state.undo(manager,host,entry);
					ctx.ui.notify("Undone: " + entry.path,"info");
					return;
				}
				if (action !== "reload") return runCommand(args,ctx,manager);
				const changed = await manager.reload(loadConfig(),host => state.forget(host));
				if (changed) registerRemoteTools(pi,manager,state);
				ctx.ui.notify("Reloaded: " + manager.config.hosts.join(", "), "info");
			} catch (error) {
				ctx.ui.notify(errorMessage(error), "error");
			}
		},
	});
	pi.on("session_shutdown", () => { state.clear(); manager.retire(); });
}
