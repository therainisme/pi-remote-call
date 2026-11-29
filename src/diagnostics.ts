import { RemoteCallError } from "./errors.ts";

export const CONNECTION_DIAGNOSTIC_STAGES = [
	"sshConfig",
	"securityPolicy",
	"knownHosts",
	"transport",
	"hostKey",
	"authentication",
	"sftp",
	"bash",
] as const;

export type ConnectionDiagnosticStage = typeof CONNECTION_DIAGNOSTIC_STAGES[number];
export type ConnectionDiagnosticStatus = "started" | "passed" | "failed";

export interface ConnectionDiagnosticEvent {
	hop: string;
	stage: ConnectionDiagnosticStage;
	status: ConnectionDiagnosticStatus;
	transport?: "direct" | "forwarded" | "proxyJump" | "proxyCommand";
}

export type ConnectionDiagnosticObserver = (event: ConnectionDiagnosticEvent) => void;

function cleanDiagnostic(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 2000);
}

export function connectionDiagnosticError(error: unknown) {
	const code = error instanceof RemoteCallError ? error.code : "E_CONNECT";
	const message = cleanDiagnostic(error instanceof Error ? error.message : String(error));
	const hint = error instanceof RemoteCallError && error.hint ? cleanDiagnostic(error.hint) : undefined;
	return { code, message, ...(hint ? { hint } : {}) };
}

export class ConnectionDiagnosticLog {
	private readonly latest = new Map<string, ConnectionDiagnosticEvent>();

	readonly observe: ConnectionDiagnosticObserver = (event) => {
		const key = `${event.hop}\u0000${event.stage}`;
		const previous = this.latest.get(key);
		this.latest.set(key, { ...previous, ...event });
	};

	get stages(): ConnectionDiagnosticEvent[] {
		return [...this.latest.values()].map((event) => ({ ...event }));
	}

	fail(host: string, error: unknown): void {
		const events = this.stages.reverse();
		const running = events.find((event) => event.status === "started");
		if (running) {
			this.observe({ ...running, status: "failed" });
			return;
		}
		const stage: ConnectionDiagnosticStage = error instanceof RemoteCallError && error.code.startsWith("E_HOST_KEY")
			? "hostKey"
			: error instanceof RemoteCallError && error.code === "E_AUTH"
				? "authentication"
				: error instanceof RemoteCallError && (error.code === "E_SSH_CONFIG" || error.code === "E_UNKNOWN_HOST")
					? "sshConfig"
					: error instanceof RemoteCallError && error.code === "E_UNSUPPORTED_SSH_OPTION"
						? "securityPolicy"
						: "transport";
		this.observe({ hop: host, stage, status: "failed" });
	}

	checks(host: string, succeeded = false): Record<ConnectionDiagnosticStage, boolean | null> {
		const events = this.stages.reverse();
		return Object.fromEntries(CONNECTION_DIAGNOSTIC_STAGES.map((stage) => {
			if (succeeded) return [stage, true];
			const event = events.find((candidate) => candidate.hop === host && candidate.stage === stage);
			return [stage, event?.status === "passed" ? true : event?.status === "failed" ? false : null];
		})) as Record<ConnectionDiagnosticStage, boolean | null>;
	}
}
