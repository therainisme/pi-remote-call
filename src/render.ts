import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const colors = ["accent", "syntaxString", "syntaxNumber", "syntaxFunction", "syntaxKeyword"] as const;

// Leave output, streaming, image rendering and expansion to Pi. Headers never
// echo write content or edit bodies, including while arguments are streaming.
export function header(operation: string): Pick<ToolRenderers, "renderCall"> {
	return {
		renderCall(input, theme, context) {
			const args = (input ?? {}) as Record<string, unknown>;
			const host = typeof args.host === "string" ? args.host : "hosts";
			let hash = 0;
			for (const ch of host) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
			const done = context.durationMs !== undefined;
			const status = context.isError ? theme.fg("error", "✗") : done ? theme.fg("success", "✓") : theme.fg("muted", "…");
			const target = args.path ?? args.command ?? args.action ?? args.remove_from ??
				(Array.isArray(args.edits) ? args.edits.length + " ranges" : "");
			const clean = (value: unknown) => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
			const label = theme.fg(colors[hash % colors.length], clean(host));
			const elapsed = done ? theme.fg("dim", "  " + Math.round(context.durationMs!) + " ms") : "";
			const detail = clean(target);
			const visible = context.expanded || detail.length <= 100 ? detail : detail.slice(0, 99) + "…";
			return new Text(status + " " + label + "  " + theme.bold(operation) + "  " + visible + elapsed, 0, 0);
		},
	};
}
