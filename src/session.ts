import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { AnchorStore, applyPatch, localPage, readAnchors, type Page, type Patch } from "./anchors.ts";
import { fileDeadline } from "./deadline.ts";
import { RemoteCallError } from "./errors.ts";
import type { HostManager } from "./host-manager.ts";
import type { SshConnection } from "./transport.ts";

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
type Section = Page & { offset: number };
type Search = { pages: Section[]; next?: number };
interface Undo { session: string; path: string; patch: Patch; identity: string }
export interface Query {
	offset?: number | string; limit?: number; match?: string; context?: number;
	cursor?: string; tail?: number; anchors?: boolean; ifUnchanged?: string;
}

function put<T>(map: Map<string,T>, key: string, value: T) {
	map.delete(key);
	map.set(key,value);
	if (map.size > 128) map.delete(map.keys().next().value!);
}

function searchBytes(bytes: Buffer, needle: string, offset: number, context: number, limit: number): Search {
	if (bytes.length > 8*1024*1024 || !isUtf8(bytes) || bytes.includes(0)) throw new Error("Search requires UTF-8 text up to 8 MiB");
	// SFTP has already loaded the bounded file. Scan linearly, retaining only
	// recent offsets; avoid splitting millions of short lines into an array.
	const noBom = bytes.subarray(0, 3).equals(Buffer.from([239,187,191])) ? 3 : 0;
	const pages: Section[] = [], starts: number[] = [];
	const digest = hash(bytes);
	let remaining = 32768, last = 0;
	for (let i = noBom, n = 1; i < bytes.length; n++) {
		starts.push(i);
		if (starts.length > context + 1) starts.shift();
		const lf = bytes.indexOf(10, i), end = lf < 0 ? bytes.length : lf + 1;
		if (n >= offset && n > last && bytes.subarray(i, end).includes(needle)) {
			if (pages.length >= limit) return { pages, next: n };
			let first = Math.max(last + 1, n - context, 1), left = starts[starts.length - 1 - n + first], right = end;
			for (let j=0; j<context && right<bytes.length; j++) {
				const next = bytes.indexOf(10,right);
				right = next < 0 ? bytes.length : next+1;
			}
			if (right-left > remaining) {
				if (pages.length) return { pages, next: n };
				if (end-i > remaining) throw new Error("Matching line exceeds 32 KiB");
				first=n; left=i; right=end;
			}
			const raw = bytes.toString("utf8",left,right);
			pages.push({ offset:first, start:left, raw, more:false, hash:digest,
				previousEnding:first===1 ? "" : bytes[left-2]===13 ? "\r\n" : "\n" });
			remaining -= right-left;
			last = first + (raw.match(/\n/g)?.length ?? 0) - Number(raw.endsWith("\n"));
		}
		i=end;
	}
	return { pages };
}

export class SessionState {
	readonly anchors = new AnchorStore();
	private identities = new Map<string,string>();
	private history = new Map<string,Undo>();
	private reads = new Map<string,string>();
	private cursors = new Map<string,unknown>();
	private pending = new Set<string>();

	forget(host: string) {
		this.anchors.removeHost(host);
		this.history.delete(host);
		this.identities.delete(host);
		for (const map of [this.reads,this.cursors]) for (const key of map.keys()) if (JSON.parse(key)[0] === host) map.delete(key);
	}
	clear() {
		this.anchors.clear(); this.identities.clear(); this.history.clear(); this.reads.clear(); this.cursors.clear();
	}
	bind(host: string, connection: SshConnection) {
		const identity = connection.facts.identity ?? "";
		if (this.identities.get(host) !== identity) this.forget(host);
		this.identities.set(host, identity);
		return identity;
	}
	record(host: string, session: string, path: string, patch?: Patch) {
		this.history.delete(host);
		if (patch && this.identities.has(host) && Buffer.byteLength(JSON.stringify(patch)) <= 2*1024*1024) {
			this.history.set(host, { session, path, patch, identity:this.identities.get(host)! });
			if (this.history.size > 8) this.history.delete(this.history.keys().next().value!);
		}
	}
	last(host: string, session: string) {
		const entry = this.history.get(host);
		if (!entry || entry.session !== session) throw new Error("No undo available for this host and session");
		return entry;
	}
	async undo(manager: HostManager, host: string, entry: Undo) {
		return fileDeadline(host, "edit", 120, undefined, signal => manager.use(host, signal, async conn => {
			if (this.bind(host,conn) !== entry.identity || this.history.get(host) !== entry) throw new Error("Undo expired");
			await conn.mutate(entry.path,"edit",signal,async () => {
				if (this.history.get(host) !== entry) throw new Error("Undo expired");
				await applyPatch(conn,entry.path,entry.patch,signal);
				if (this.history.get(host) === entry) this.history.delete(host);
				this.anchors.removeFile(entry.session,host,entry.path);
			});
		}));
	}
	summarize(host:string, session:string, path:string, query: Query, text:string) {
		const key = JSON.stringify([host,session,path,query.offset,query.limit,query.match,query.context,query.anchors,query.tail,query.cursor]);
		const digest = hash(text);
		const same = this.reads.get(key) === digest;
		put(this.reads,key,digest);
		return same && query.ifUnchanged ? "Unchanged requested output since previous read (" + Buffer.byteLength(text) + " bytes)." : text;
	}
	async special(conn:SshConnection, session:string, host:string, path:string, q:Query, signal:AbortSignal) {
		const identity = this.bind(host,conn);
		const check = () => {
			signal.throwIfAborted();
			if (this.identities.get(host) !== identity) throw new Error("Host identity changed; read again");
		};
		if (q.cursor) {
			if (conn.facts.fileMode !== "python") throw new Error("Cursor requires Python text mode");
			const key = JSON.stringify([host,session,path]);
			if (this.pending.has(key)) throw new Error("Log cursor already in use");
			this.pending.add(key);
			try {
				const result = await conn.runPythonFileOperation({ operation:"read", path, log:this.cursors.get(key) ?? null, tail:q.tail },signal) as
					{content:string; cursor:unknown; more:boolean; reset:boolean};
				check();
				put(this.cursors,key,result.cursor);
				return (result.reset ? "[Log rotated or truncated; restarted]\n" : "") + (result.content || "[No new complete text]") + (result.more ? "\n[Continue with cursor:previous]" : "");
			} finally { this.pending.delete(key); }
		}
		if (q.match !== undefined) {
			if (!q.match || /[\r\n\0]/.test(q.match)) throw new Error("Use one nonempty literal line fragment");
			const offset = Number(q.offset ?? 1), context = q.context ?? 2, limit = Math.min(q.limit ?? 20,100);
			const { pages, next } = conn.facts.fileMode === "python" ? await conn.runPythonFileOperation({operation:"read", path, anchors:true, match:q.match, context, limit, offset},signal) as Search :
				searchBytes(await conn.editOperations(signal).readFile(path),q.match,offset,context,limit);
			check();
			return pages.map(p => "@@ Line " + p.offset + " @@\n" + (q.anchors ? this.anchors.serve(session,host,path,p.offset,p) : p.raw)).join("\n") +
				(next ? "\n[More matches; offset=" + next + "]" : pages.length ? "" : "No matches.");
		}
		const ref = typeof q.offset === "string" ? this.anchors.position(session,host,path,q.offset) : undefined;
		const line = ref?.line ?? Number(q.offset ?? 1);
		const page = await readAnchors(conn,path,line,Math.min(q.limit ?? 2000,2000),signal);
		check();
		if (ref && ref.hash !== page.hash) throw new RemoteCallError("E_REMOTE_FILE_CHANGED","[E_STALE_ANCHOR] File changed; re-read with anchors:true");
		return this.anchors.serve(session,host,path,line,page);
	}
	exact(session:string, host:string, path:string, feedback:{inverse?:Patch;page?:Section}) {
		this.record(host,session,path,feedback.inverse);
		this.anchors.removeFile(session,host,path);
		const page = feedback.page;
		if (page) return this.anchors.serve(session,host,path,page.offset,page);
		return "";
	}
	localFeedback(old:Buffer, current:Buffer, line:number, context?:number) {
		const offset = Math.max(1,line-(context ?? 0));
		return { inverse:{hash:hash(current),spans:[{start:0,end:current.length,replacement:old.toString()}]},
			page:context === undefined ? undefined : {...localPage(current,offset,2*context+1),offset} };
	}
}
