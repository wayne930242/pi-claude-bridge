import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { AssistantMessage, Tool } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ccChildEnv } from "./cc-child.js";
import { createToolServer } from "./mcp-server.js";
import { MCP_SERVER_NAME } from "./skills.js";

// No auth store, token or account identifier in the event or the journal.
function accountMark(): string | undefined {
	try {
		const path = join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
		const account = JSON.parse(readFileSync(path, "utf8"))?.oauthAccount;
		const id = account?.accountUuid || account?.emailAddress;
		if (typeof id === "string" && id) return id;
	} catch { /* With no mark, only a cache hit can justify another ping. */ }
	return undefined;
}

interface Run {
	events: ExtensionAPI["events"];
	current?: AbortController;
}
const runs = new Map<string, Run>();
export const cacheTouched = new WeakMap<AssistantMessage, number>();

export function forgetCache(id: string) {
	runs.get(id)?.current?.abort();
	runs.delete(id);
}

/** Offer nothing for the turn in progress: its cache expires before a ping, or a ping would be billed. */
export function withholdCache(id: string | null) {
	if (id) runs.get(id)?.current?.abort();
}

/** Extra Usage pays, whether a used-up plan window sent the request there or it was billed there anyway. */
export const billedExtra = (info?: { isUsingOverage?: boolean; overageInUse?: boolean }) => info?.isUsingOverage === true || info?.overageInUse === true;

export function startCacheRun(id: string, events: ExtensionAPI["events"]) {
	forgetCache(id);
	if (events && process.env.PI_SUBAGENT_AUTO_EXIT !== "1") runs.set(id, { events });
}

// A fresh foreground request revokes even a previously delivered callback. A
// parked query never publishes one: only a successful final result can do so.
export function beginCacheTurn(id: string | null, window: number, env?: Record<string, string>) {
	const run = id && runs.get(id);
	if (!run) return undefined;
	run.current?.abort();
	// Per-request env may select a different endpoint or account. Neither keep
	// those credentials around nor silently switch to the process defaults.
	if (window !== 1_000_000 || (env && Object.keys(env).length)) return undefined;
	const lease = run.current = new AbortController();
	return { sessionId: id, signal: lease.signal, events: run.events, account: accountMark() };
}

type Turn = NonNullable<ReturnType<typeof beginCacheTurn>>;

export function offerCache(turn: Turn, output: AssistantMessage, resume: string, options: Options, tools: Tool[], launch: typeof query) {
	const at = cacheTouched.get(output);
	if (at === undefined || turn.signal.aborted || output.stopReason !== "stop" || !options.strictMcpConfig) return;
	const { input, cacheRead, cacheWrite } = output.usage;
	// Keep only the prompt inputs. Never retain the foreground child, its env,
	// the connected SDK server or a handler with access to pi's live tool queue.
	const { cwd, model, systemPrompt, thinking, effort, betas, settings, pathToClaudeCodeExecutable, extraArgs } = options;
	const base: Options = {
		cwd, model, systemPrompt, thinking, effort, betas, settings, pathToClaudeCodeExecutable,
		extraArgs: { ...extraArgs }, tools: [], strictMcpConfig: true, settingSources: [],
		permissionMode: "bypassPermissions", includePartialMessages: true,
		resume, forkSession: true, persistSession: false, maxTurns: 1,
	};
	const definitions = tools.map(({ name, description, parameters }) => ({
		name, description, inputSchema: parameters,
		handler: async () => { throw new Error("Tools disabled during cache refresh"); },
	}));
	let busy = false;
	async function ping(signal: AbortSignal) {
		if (busy || signal.aborted || turn.signal.aborted || accountMark() !== turn.account) return undefined;
		busy = true;
		try {
			return await refresh(launch, AbortSignal.any([turn.signal, signal, AbortSignal.timeout(60_000)]), {
				...base, env: ccChildEnv({ CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "", CLAUDE_CODE_RESUME_PROMPT: "" }),
				mcpServers: definitions.length ? { [MCP_SERVER_NAME]: createToolServer(MCP_SERVER_NAME, definitions) } : undefined,
			});
		} finally { busy = false; }
	}
	try {
		turn.events.emit("claude-bridge:cache-ready", {
			v: 1, sessionId: turn.sessionId, modelId: output.model, at, tokens: input + cacheRead + cacheWrite, ping,
		});
	} catch { /* A listener must not fail the real turn. */ }
}

async function refresh(launch: typeof query, signal: AbortSignal, options: Options) {
	const result = { ok: false, cacheRead: 0, cacheWrite: 0, at: Date.now() };
	let child: ReturnType<typeof query> | undefined;
	function close() {
		try { child?.close(); } catch { /* Already stopped. */ }
		child = undefined;
	}
	try {
		child = launch({ prompt: "Do not call tools. Reply with just OK.", options });
		signal.addEventListener("abort", close, { once: true });
		for await (const message of child) {
			if (signal.aborted || (message.type === "system" && (message.subtype === "api_retry" || message.subtype === "model_refusal_fallback"))
				|| (message.type === "rate_limit_event" && (message.rate_limit_info.status === "rejected" || billedExtra(message.rate_limit_info)))) {
				close();
				break;
			}
			if (message.type === "stream_event" && message.event.type === "message_start") result.at = Date.now();
			if (message.type !== "result") continue;
			result.cacheRead = message.usage?.cache_read_input_tokens ?? 0;
			result.cacheWrite = message.usage?.cache_creation_input_tokens ?? 0;
			result.ok = message.subtype === "success" && !message.is_error;
			break;
		}
	} catch { /* Fail closed, never use the foreground error or quota handlers. */ }
	finally {
		signal.removeEventListener("abort", close);
		close();
	}
	return result;
}
