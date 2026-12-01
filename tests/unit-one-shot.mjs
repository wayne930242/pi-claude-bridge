/**
 * Tests for isForeignOneShot — the provider-entry discriminator that sends a
 * reviewer/judge call (own rubric, one user message, no tools) to the isolated
 * one-shot path instead of the main lane.
 * Pins: every condition is required; a conversation turn (tools present, or a
 * pi system message) never qualifies.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isForeignOneShot } from "../src/one-shot.js";

const user = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
const assistant = () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 0 });
const tool = { name: "bash", description: "run", parameters: { type: "object", properties: {} } };
const unresolvable = () => { throw new Error("no pi system message"); };
const resolvable = () => ({ key: "captured" });

const reviewerCall = (over = {}) => ({ systemPrompt: "You are a permission reviewer. Answer allow or deny.", messages: [user("{\"evidence\":{}}")], ...over });

describe("isForeignOneShot", () => {
	it("routes a reviewer-shaped call: own rubric, one user message, no tools", () => {
		assert.equal(isForeignOneShot(reviewerCall(), unresolvable), true);
		assert.equal(isForeignOneShot(reviewerCall({ tools: [] }), unresolvable), true);
	});

	it("keeps a conversation turn whose prompt came from pi system messages", () => {
		assert.equal(isForeignOneShot(reviewerCall(), resolvable), false);
	});

	it("never routes a call that carries tools, even with an unresolvable prompt", () => {
		assert.equal(isForeignOneShot(reviewerCall({ tools: [tool] }), unresolvable), false);
	});

	it("requires exactly one user message", () => {
		assert.equal(isForeignOneShot(reviewerCall({ messages: [user("a"), assistant(), user("b")] }), unresolvable), false);
		assert.equal(isForeignOneShot(reviewerCall({ messages: [assistant()] }), unresolvable), false);
		assert.equal(isForeignOneShot(reviewerCall({ messages: [] }), unresolvable), false);
	});

	it("requires a system prompt", () => {
		assert.equal(isForeignOneShot(reviewerCall({ systemPrompt: undefined }), unresolvable), false);
		assert.equal(isForeignOneShot(reviewerCall({ systemPrompt: "" }), unresolvable), false);
	});

	it("does not consult the resolver when a structural condition already fails", () => {
		let called = false;
		isForeignOneShot(reviewerCall({ tools: [tool] }), () => { called = true; throw new Error("x"); });
		assert.equal(called, false);
	});
});

// The provider's own resolver, fed what pi's ModelRuntime hands over: pi-ai's
// normalizeContext folds a caller's plain systemPrompt into a leading system message,
// so "has a system message" cannot be what marks pi's prompt.
describe("provider routing of a foreign one-shot", async () => {
	const { normalizeContext } = await import("@earendil-works/pi-ai");
	const mod = await import("../src/index.js");
	const { __test } = mod;
	let providerConfig;
	mod.default({ on: () => {}, registerProvider: (_name, config) => { providerConfig = config; } });
	const model = providerConfig.models[0];
	const launch = async (context) => {
		const launches = [];
		__test.setQuery(({ prompt, options }) => {
			launches.push(options);
			const gen = (async function* () {
				if (typeof prompt !== "string") {
					const initial = (await prompt[Symbol.asyncIterator]().next()).value;
					yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
					yield { type: "user", isReplay: true, parent_tool_use_id: null, uuid: initial.uuid, message: initial.message };
					yield { type: "assistant", parent_tool_use_id: null, uuid: "a1", message: { id: "msg_a", model: model.id, content: [{ type: "text", text: "ok" }] } };
				}
				yield { type: "result", subtype: "success", is_error: false, result: "ok" };
			})();
			gen.interrupt = async () => {};
			gen.close = () => {};
			return gen;
		});
		try {
			const output = await providerConfig.streamSimple(model, context, { sessionId: "main" }).result();
			assert.equal(output.stopReason, "stop", output.errorMessage);
		} finally {
			__test.setQuery(null);
			__test.resetSharedSession();
		}
		assert.equal(launches.length, 1);
		return launches[0];
	};

	it("serves an extension's call through ModelRuntime on the isolated path", async () => {
		const options = await launch(normalizeContext({ systemPrompt: "You are the advisor.", messages: [user("What is the word?")] }));
		assert.equal(options.persistSession, false);
		assert.equal(options.maxTurns, 1);
		assert.equal(options.systemPrompt, "You are the advisor.");
	});

	it("keeps pi's own tool-less turn on the main lane", async () => {
		const piTurn = { messages: [{ role: "system", content: "", sections: { identity: "You are pi." }, timestamp: 1_700_000_000_000 }, user("hello")] };
		const options = await launch(piTurn);
		assert.notEqual(options.persistSession, false);
	});
});
