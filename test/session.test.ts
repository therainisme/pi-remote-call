import test from "node:test";
import assert from "node:assert/strict";
import { SessionState } from "../src/session.ts";
import { headTail } from "../src/output.ts";
import { SshConnection } from "../src/transport.ts";
import { applyPatch } from "../src/anchors.ts";
import type { HostManager } from "../src/host-manager.ts";

test("identity-bound search and offset, summary, undo and external write protection",async()=>{
	const state=new SessionState();
	const signal=new AbortController().signal;
	let text="x\n猫\ntail\n";
	const conn={facts:{fileMode:"sftp",identity:"key1"},editOperations:()=>({
		readFile:async()=>Buffer.from(text),writeFile:async(_:string,value:string)=>{text=value;},
	}),mutate:async(_:string,_op:string,_signal:AbortSignal,fn:()=>Promise<void>)=>fn()} as unknown as SshConnection;
	const manager={use:async(_:string,_signal:AbortSignal,fn:(c:SshConnection)=>Promise<void>)=>fn(conn)} as unknown as HostManager;
	const read=(options:object)=>state.special(conn,"s","h","p",options,signal);
	const result=await read({match:"猫",context:0,anchors:true});
	const id=result.match(/([a-z]{5})│猫/)![1];
	assert.match(await read({offset:id}),/│猫\n[a-z]{5}│tail/);
	const summary=()=>state.summarize("h","s","p",{ifUnchanged:"summary"},result);
	assert.equal(summary(),result); assert.match(summary(),/Unchanged/);
	const plan=await state.anchors.plan("s","h",{remove_from:id,remove_to:id,text:"new"});
	const hash=await applyPatch(conn,"p",plan.patch,signal);
	state.record("h","s","p",plan.inverse(hash));
	plan.commit(hash);
	const entry=state.last("h","s");
	text="external";
	await assert.rejects(state.undo(manager,"h",entry),/STALE/);
	assert.equal(text,"external");
	text="x\nnew\ntail\n";
	await state.undo(manager,"h",entry);
	assert.equal(text,"x\n猫\ntail\n");
	assert.throws(()=>state.last("h","s"));
	const ref=(await read({anchors:true})).slice(0,5);
	conn.facts.identity="key2";
	await assert.rejects(read({offset:ref}),/STALE/);
});

test("head-tail preserves both ends of a large unterminated output",async()=>{
	const ops=headTail({exec:async(_,__,{onData})=>{
		onData(Buffer.from("first"+"x".repeat(90000)+"last"));return {exitCode:0};
	}});
	let output="";
	await ops.exec("true","/",{onData:b=>{output+=b.toString();}});
	assert(output.startsWith("first") && output.endsWith("last"));
	assert(output.length<50000);
});

test("short lines retain their tail when only line count triggers truncation", async()=>{
	const ops=headTail({exec:async(_,__,{onData})=>{onData(Buffer.from("a\n".repeat(3000)+"done"));return {exitCode:0};}});
	let output="";
	await ops.exec("true","/",{onData:b=>{output+=b;}});
	assert(output.endsWith("done"));
});
