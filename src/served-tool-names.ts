// The names Claude Code serves pi's tools under, and what the model is told about them.
//
// The provider runs Claude Code with `tools: []` and serves every pi tool over MCP as
// `mcp__custom-tools__<name>`. pi's prompt names its tools bare (`tower_reply`), so the
// model sometimes calls the bare name. Claude Code answers that call itself with
// "No such tool available: tower_reply", which does not say what the name should be,
// and never dispatches it, so pi never sees it. Some models guess the prefix from
// there; others repeat the bare name until the run ends.

import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { MCP_TOOL_PREFIX } from "./skills.js";

/** Appended to the system prompt of every query that serves tools. Constant, so it
 *  costs one prompt-cache rewrite when it first ships and none after. */
export const SERVED_TOOL_NAMES_RULE =
	`pi tools are served as \`${MCP_TOOL_PREFIX}<name>\`, so call \`<name>\` as \`${MCP_TOOL_PREFIX}<name>\`: `
	+ `for example, call \`read\` as \`${MCP_TOOL_PREFIX}read\`.`;

/** The system prompt a query sends: pi's prompt, plus the naming rule when it serves tools. */
export function withServedToolNamesRule(systemPrompt: string | undefined, servesTools: boolean): string | undefined {
	if (!servesTools) return systemPrompt;
	return systemPrompt ? `${systemPrompt}\n\n${SERVED_TOOL_NAMES_RULE}` : SERVED_TOOL_NAMES_RULE;
}

/** The served name of a pi tool the model called by its bare name, or undefined when
 *  the name is served as is or is no pi tool at all. `servedToPi` maps served names
 *  to pi names. */
export function servedNameForBareCall(name: string, servedToPi: ReadonlyMap<string, string>): string | undefined {
	if (servedToPi.has(name)) return undefined;
	const served = `${MCP_TOOL_PREFIX}${name}`;
	return servedToPi.has(served) ? served : undefined;
}

/** What the model is told after calling pi tools by their bare names. */
export function servedNameHint(bareNames: readonly string[], servedToPi: ReadonlyMap<string, string>): string | undefined {
	const bare = [...new Set(bareNames)].filter((name) => servedNameForBareCall(name, servedToPi));
	if (!bare.length) return undefined;
	return `No tool is named ${bare.map((name) => `\`${name}\``).join(", ")}; pi tools are served as \`${MCP_TOOL_PREFIX}<name>\`.\n`
		+ bare.map((name) => `\`${name}\` is served as \`${MCP_TOOL_PREFIX}${name}\`: call it by that name.`).join("\n");
}

/** A PostToolBatch hook that tells the model the served name of each pi tool it just
 *  called by its bare name.
 *
 *  Claude Code fires no PreToolUse, PostToolUse or PostToolUseFailure hook for a call
 *  under a name it does not serve, and its tool_result for that call is its own, so
 *  the bridge cannot answer the call itself. PostToolBatch does fire, with the call's
 *  name, and its additionalContext rides on the model's next request, right after
 *  Claude Code's "No such tool available" (CC 2.1.321). Claude Code records it in its
 *  session as an attachment, like the rejected call itself, none of which pi holds. */
export function servedNameHintHook(servedToPi: ReadonlyMap<string, string>): HookCallback {
	return async (input) => {
		if (input.hook_event_name !== "PostToolBatch") return {};
		const hint = servedNameHint(input.tool_calls.map((call) => call.tool_name), servedToPi);
		return hint ? { hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext: hint } } : {};
	};
}

/** Whether pi's current tools are the ones a query serves: the same names, in any
 *  order. A description or schema change alone does not count, since the model can
 *  still call every tool it is offered. */
export function sameToolNames(served: readonly string[], current: readonly string[]): boolean {
	const set = new Set(served);
	return set.size === new Set(current).size && current.every((name) => set.has(name));
}
