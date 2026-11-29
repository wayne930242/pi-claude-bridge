// Real SDK and Claude Code against a local API stub: the names Claude Code serves
// pi's tools under, and the tool set a query serves.
// - The model sometimes calls a pi tool by its bare name (`tower_reply`), which
//   Claude Code does not serve: it serves `mcp__custom-tools__tower_reply`. CC
//   answers the call itself with "No such tool available" and the call never
//   reaches pi, so the model must learn the served name from its next request.
// - A tool pi registers while a query sits parked on a tool result (an extension
//   adding tools after a session recovery) must reach Claude Code at that turn
//   boundary, not only at the next user prompt.
import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
process.env.CLAUDE_BRIDGE_DEBUG = "1";
const mod = await import("../src/index.js");
const { __test } = mod;
const handlers = {};
let provider;
mod.default({ on: (name, fn) => { (handlers[name] ??= []).push(fn); }, registerProvider: (_id, value) => { provider = value; } });
const model = provider.models[0];
const tool = (name) => ({ name, description: name, parameters: { type: "object", properties: { path: { type: "string" } } } });
const cwd = mkdtempSync(join(tmpdir(), "served-tool-names-"));
const env = {};
const sessions = [];
const launches = [];
/** Per main request: { messages, tools, system } as Claude Code sent them. */
const requests = [];
const warnings = [];
const ui = { notify: (text, level) => { if (level === "warning") warnings.push(text); } };
/** The tool calls of each model response to come, by the exact name the model
 *  uses. A response with none, or past the end, ends the turn. */
let plan = [];
// A prompt starting "again" gets a text answer; anything else the next response of `plan`.
const server = createServer(async (request, response) => {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	if (request.method !== "POST" || !request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
		response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
		return;
	}
	const body = JSON.parse(Buffer.concat(chunks).toString());
	requests.push({
		messages: JSON.stringify(body.messages),
		tools: (body.tools ?? []).map((t) => t.name),
		system: (Array.isArray(body.system) ? body.system : [{ text: body.system ?? "" }]).map((b) => b.text ?? "").join("\n"),
	});
	const n = requests.length;
	const calls = JSON.stringify(body.messages.findLast((m) => m.role === "user")).includes("again") ? [] : plan.shift() ?? [];
	const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
	const block = (index, content_block, delta) => [
		event("content_block_start", { index, content_block }),
		event("content_block_delta", { index, delta }),
		event("content_block_stop", { index }),
	];
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end([
		event("message_start", { message: { id: `msg_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
		...block(0, { type: "text", text: "" }, { type: "text_delta", text: `Step ${n}.` }),
		...calls.flatMap((name, i) => block(i + 1, { type: "tool_use", id: `toolu_${n}_${i}`, name, input: {} }, { type: "input_json_delta", partial_json: "{}" })),
		event("message_delta", { delta: { stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
		event("message_stop", {}),
	].join(""));
});

before(async () => {
	mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	Object.assign(env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "offline-test", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" });
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
	__test.setQuery((params) => { launches.push(params.options); return query(params); });
});
after(async () => {
	__test.setQuery(null);
	for (const sid of sessions) for (const fn of handlers.session_shutdown) fn({}, { sessionManager: { getSessionId: () => sid } });
	for (const key of Object.keys(env)) delete process.env[key];
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	rmSync(cwd, { recursive: true, force: true });
});

async function settle(promise) {
	let timer;
	try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the turn hung")), 30_000); })]); }
	finally { clearTimeout(timer); }
}

/** A pi session whose model gives these responses. */
function session(sid, responses) {
	plan = responses;
	sessions.push(sid);
	for (const fn of handlers.session_start) fn({}, { cwd, ui, sessionManager: { getSessionId: () => sid } });
	const history = [{ role: "user", content: "call probe", timestamp: 1 }];
	/** One provider call with these tools. */
	const call = async (tools) => {
		const message = await settle(provider.streamSimple(model, { messages: history, tools }, { sessionId: sid }).result());
		history.push(message);
		return message;
	};
	const resultText = `probe ran for ${sid}`;
	const returnResults = (message) => {
		for (const b of message.content.filter((b) => b.type === "toolCall")) {
			history.push({ role: "toolResult", toolCallId: b.id, toolName: b.name, content: [{ type: "text", text: resultText }], isError: false, timestamp: 1 });
		}
	};
	/** One more prompt with these tools completes. */
	const nextPrompt = async (tools) => {
		for (const fn of handlers.agent_start) await fn({ type: "agent_start" }, { getSystemPrompt: () => "", sessionManager: { getSessionId: () => sid } });
		history.push({ role: "user", content: `again ${sid}`, timestamp: 1 });
		assert.equal((await call(tools)).stopReason, "stop");
	};
	return { call, returnResults, nextPrompt, resultText, history };
}

const lastSyncPath = (sid) => readFileSync(process.env.CLAUDE_BRIDGE_DEBUG_PATH, "utf8")
	.match(new RegExp(`syncResult: path=\\S+(?=.*piSession=${sid}$)`, "gm"))?.at(-1);

it("the system prompt tells the model the names pi's tools are served under", { timeout: 60_000 }, async () => {
	const s = session("names-rule", []);
	assert.equal((await s.call([tool("probe")])).stopReason, "stop");
	assert.match(requests.at(-1).system, /pi tools are served as `mcp__custom-tools__<name>`/);
	assert.match(launches.at(-1).systemPrompt.append, /call `read` as `mcp__custom-tools__read`/);
});

it("a bare pi tool name gets the served name on the model's next request, and pi is warned", { timeout: 60_000 }, async () => {
	const s = session("names-bare", [["probe"], ["mcp__custom-tools__probe"]]);
	const tools = [tool("probe")];
	const first = await s.call(tools);
	assert.equal(first.stopReason, "toolUse");
	assert.deepEqual(first.content.filter((b) => b.type === "toolCall").map((b) => [b.name, b.id]), [["probe", `toolu_${requests.length}_0`]]);
	// The request that answers the bare call. Its only mention of the served name in the
	// conversation is the bridge's hint: the model's own call used the bare name.
	const answered = requests.at(-1).messages;
	assert.ok(answered.includes("No such tool available: probe"), "Claude Code did not reject the bare name");
	assert.match(answered, /`probe` is served as `mcp__custom-tools__probe`/);
	assert.ok(warnings.some((w) => w.includes("probe") && w.includes("mcp__custom-tools__probe")), `no warning names the served name: ${JSON.stringify(warnings)}`);
	s.returnResults(first);
	assert.equal((await s.call(tools)).stopReason, "stop");
	await s.nextPrompt(tools);
	assert.equal(lastSyncPath("names-bare"), "syncResult: path=reuse", "the hint broke reuse of the recorded session");
});

it("a served call gets no hint", { timeout: 60_000 }, async () => {
	const s = session("names-served", [["mcp__custom-tools__probe"]]);
	const tools = [tool("probe")];
	const before = warnings.length;
	const first = await s.call(tools);
	s.returnResults(first);
	assert.equal((await s.call(tools)).stopReason, "stop");
	assert.doesNotMatch(requests.at(-1).messages, /is served as/);
	assert.equal(warnings.length, before);
});

it("a tool pi registers while the query is parked reaches Claude Code with the tool result", { timeout: 60_000 }, async () => {
	const s = session("names-added", [["mcp__custom-tools__probe"]]);
	const first = await s.call([tool("probe")]);
	assert.equal(first.stopReason, "toolUse");
	assert.ok(!requests.at(-1).tools.includes("mcp__custom-tools__extra"));
	s.returnResults(first);
	const added = [tool("probe"), tool("extra")];
	assert.equal((await s.call(added)).stopReason, "stop");
	const next = requests.at(-1);
	assert.ok(next.tools.includes("mcp__custom-tools__extra"), `the request after the result still serves ${JSON.stringify(next.tools)}`);
	assert.ok(next.messages.includes(s.resultText), "pi's result for probe is missing from the next request");
	await s.nextPrompt(added);
	assert.ok(requests.at(-1).tools.includes("mcp__custom-tools__extra"), "the next prompt lost the added tool");
});

// A resumed session does not replay the tools it was recorded with: the tools ride on
// the query's MCP server, which every query builds fresh. Reuse, prefix-write and fork.
it("a tool added between prompts reaches Claude Code on a reused session", { timeout: 60_000 }, async () => {
	const s = session("names-between", []);
	assert.equal((await s.call([tool("probe")])).stopReason, "stop");
	await s.nextPrompt([tool("probe"), tool("extra")]);
	assert.equal(lastSyncPath("names-between"), "syncResult: path=reuse");
	assert.ok(requests.at(-1).tools.includes("mcp__custom-tools__extra"), `a reused session served ${JSON.stringify(requests.at(-1).tools)}`);
});

it("a tool added before a rewind reaches Claude Code on the forked session", { timeout: 60_000 }, async () => {
	const s = session("names-fork", []);
	const tools = [tool("probe")];
	assert.equal((await s.call(tools)).stopReason, "stop");
	await s.nextPrompt(tools);
	await s.nextPrompt(tools);
	// Rewind to the first answer, as pi's /tree does, and prompt from there with one more tool.
	s.history.splice(2);
	await s.nextPrompt([tool("probe"), tool("extra")]);
	assert.match(lastSyncPath("names-fork"), /path=fork/);
	assert.ok(requests.at(-1).tools.includes("mcp__custom-tools__extra"), `a forked session served ${JSON.stringify(requests.at(-1).tools)}`);
});

it("an unchanged tool set keeps the parked query", { timeout: 60_000 }, async () => {
	const s = session("names-unchanged", [["mcp__custom-tools__probe"]]);
	const tools = [tool("probe"), tool("extra")];
	const first = await s.call(tools);
	const launched = launches.length;
	s.returnResults(first);
	// Same names in another order: nothing the model can call changed.
	assert.equal((await s.call([...tools].reverse())).stopReason, "stop");
	assert.equal(launches.length, launched, "an unchanged tool set started a new query");
});
