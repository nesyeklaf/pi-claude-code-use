import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent, Context } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { getModel, normalizeContext } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import piClaudeCodeUse, { _test } from "../extensions/index.js";

type ToolInfo = ReturnType<ExtensionAPI["getAllTools"]>[number];
type ToolRegistration = Parameters<ExtensionAPI["registerTool"]>[0];
type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => unknown | Promise<unknown>;

const FLAT = "fabric_exec";
const ALIAS = "mcp__fabric__fabric_exec";
const FOREIGN = "mcp__other__lookup";
const model = { ...getModel("anthropic", "claude-fable-5-1"), baseUrl: "http://127.0.0.1:9" };
let scratch: string;

function tool(name: string): ToolInfo {
	return {
		name,
		description: `${name} description`,
		parameters: Type.Object({ code: Type.Optional(Type.String()) }),
		exposure: "direct",
		sourceInfo: {
			path: "/home/u/.pi/agent/npm/node_modules/pi-fabric/extensions/index.ts",
			source: "test",
			scope: "user",
			origin: "package",
		},
	} as ToolInfo;
}

async function createRuntime() {
	const registered = new Map<string, ToolInfo>();
	let active: string[] = [];
	const handlers = new Map<string, Handler>();
	const addTool = (value: ToolInfo) => {
		if (!registered.has(value.name)) active.push(value.name);
		registered.set(value.name, value);
	};
	const api = {
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		registerMarkdownTransformer: vi.fn(),
		getAllTools: () => [...registered.values()],
		getActiveTools: () => active,
		setActiveTools: (names: string[]) => {
			active = names;
		},
		registerTool: (definition: ToolRegistration) => addTool({ ...tool(definition.name), ...definition }),
	};
	const ctx = { cwd: scratch, model, modelRegistry: { isUsingOAuth: () => true } } as unknown as ExtensionContext;
	const emit = async (name: string, event: Record<string, unknown> = {}) => {
		const handler = handlers.get(name);
		if (!handler) throw new Error(`Missing handler: ${name}`);
		return handler({ type: name, ...event }, ctx);
	};
	addTool(tool("read"));
	addTool(tool(FLAT));
	await piClaudeCodeUse(api as unknown as ExtensionAPI);
	await emit("session_start");
	await emit("before_agent_start");
	return { emit, registered, active: () => active };
}

function sse(events: Array<Record<string, unknown>>): Response {
	const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function toolUseResponse(names: string[]): Response {
	return sse([
		{
			type: "message_start",
			message: { id: "msg_1", model: model.id, usage: { input_tokens: 1, output_tokens: 0 } },
		},
		...names.flatMap((name, index) => [
			{
				type: "content_block_start",
				index,
				content_block: { type: "tool_use", id: `toolu_${index}`, name, input: {} },
			},
			{ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: '{"code":"1"}' } },
			{ type: "content_block_stop", index },
		]),
		{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	]);
}

/** Drive Pi's real Anthropic OAuth adapter against a canned SSE response, wired the way Pi's SDK wires extensions. */
async function streamToolUse(
	runtime: Awaited<ReturnType<typeof createRuntime>>,
	names: string[],
	opts: { hook: boolean },
): Promise<{ firstNames: string[]; final: AssistantMessage }> {
	const context: Context = {
		systemPrompt: "test",
		messages: [{ role: "user", content: "go", timestamp: 0 }],
		tools: [...runtime.registered.values()].filter((value) => runtime.active().includes(value.name)),
	};
	const events = stream(model, normalizeContext(context), {
		apiKey: "sk-ant-oat-test-never-sent",
		fetch: vi.fn(async () => toolUseResponse(names)),
		onProviderStreamEvent: opts.hook
			? (data) =>
					runtime.emit("provider_stream_event", {
						provider: model.provider,
						api: model.api,
						model: model.id,
						data,
					}) as Promise<void>
			: undefined,
	});
	// The TUI binds a tool row's renderers on the first update that contains the
	// toolCall, so the name at toolcall_start is what decides rendering.
	const firstNames: string[] = [];
	for await (const event of events as AsyncIterable<AssistantMessageEvent>) {
		if (event.type === "toolcall_start") {
			const block = event.partial.content[event.contentIndex];
			if (block?.type === "toolCall") firstNames.push(block.name);
		}
	}
	return { firstNames, final: await events.result() };
}

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "ccu-stream-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(scratch, "agent"));
	vi.stubEnv("PI_CLAUDE_CODE_USE_DISABLE_AUTO_ALIAS", "0");
	_test.registeredMcpAliases.clear();
	_test.autoActivatedAliases.clear();
	_test.aliasAssignments.clear();
	_test.registeredAliasRoutes.clear();
	_test.aliasSourceMeta.clear();
	_test.aliasExactNames.clear();
	_test.setLastManagedToolList(undefined);
	_test.refreshAliasMap([]);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(scratch, { recursive: true, force: true });
});

describe("unaliasStreamedToolUse", () => {
	const start = (name: string) => ({
		type: "content_block_start",
		index: 0,
		content_block: { type: "tool_use", id: "toolu_1", name, input: {} },
	});

	it("rewrites aliases registered by this extension to their flat name", async () => {
		await createRuntime();
		const data = start(ALIAS);
		_test.unaliasStreamedToolUse(data);
		expect(data.content_block.name).toBe(FLAT);
	});

	it("resolves aliases case-insensitively", async () => {
		await createRuntime();
		const data = start(ALIAS.toUpperCase());
		_test.unaliasStreamedToolUse(data);
		expect(data.content_block.name).toBe(FLAT);
	});

	it("leaves foreign mcp__ tools, flat names, and other events untouched", async () => {
		await createRuntime();
		for (const name of [FOREIGN, FLAT, "Read"]) {
			const data = start(name);
			_test.unaliasStreamedToolUse(data);
			expect(data.content_block.name).toBe(name);
		}
		const text = { type: "content_block_start", index: 0, content_block: { type: "text", text: ALIAS } };
		_test.unaliasStreamedToolUse(text);
		expect(text.content_block.text).toBe(ALIAS);
		const delta = { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ALIAS } };
		_test.unaliasStreamedToolUse(delta);
		expect(delta.delta.partial_json).toBe(ALIAS);
		for (const value of [undefined, null, "x", [start(ALIAS)]]) {
			expect(() => _test.unaliasStreamedToolUse(value)).not.toThrow();
		}
	});

	it("ignores stream events from other providers", async () => {
		const runtime = await createRuntime();
		const data = start(ALIAS);
		await runtime.emit("provider_stream_event", { provider: "openai", api: "openai-responses", model: "x", data });
		expect(data.content_block.name).toBe(ALIAS);
		await runtime.emit("provider_stream_event", { provider: "anthropic", api: model.api, model: model.id, data });
		expect(data.content_block.name).toBe(FLAT);
	});
});

describe("streamed tool calls through Pi's Anthropic adapter", () => {
	it("carry the flat name from the first stream update when the hook runs", async () => {
		const runtime = await createRuntime();
		expect(_test.FLAT_TO_MCP.get(FLAT)).toBe(ALIAS);
		const { firstNames, final } = await streamToolUse(runtime, [ALIAS, FOREIGN], { hook: true });
		expect(final.stopReason).toBe("toolUse");
		expect(firstNames).toEqual([FLAT, FOREIGN]);
		const calls = final.content.filter((block) => block.type === "toolCall");
		expect(calls.map((call) => call.name)).toEqual([FLAT, FOREIGN]);
		expect(calls[0]).toMatchObject({ id: "toolu_0", arguments: { code: "1" } });
		// message_end has nothing left to rewrite.
		expect(_test.unaliasToolCalls(final)).toBeUndefined();
	});

	it("without the hook the row starts under the alias and only message_end fixes it (pre-fork behavior)", async () => {
		const runtime = await createRuntime();
		const { firstNames, final } = await streamToolUse(runtime, [ALIAS], { hook: false });
		expect(firstNames).toEqual([ALIAS]);
		const rewritten = _test.unaliasToolCalls(final) as AssistantMessage;
		expect(rewritten.content.find((block) => block.type === "toolCall")).toMatchObject({ name: FLAT });
	});

	it("still sends the alias to Anthropic when the flat call is replayed in history", async () => {
		const runtime = await createRuntime();
		const payload = {
			tools: [
				{ name: "Read", input_schema: {} },
				{ name: FLAT, input_schema: {} },
			],
			messages: [
				{ role: "user", content: "go" },
				{ role: "assistant", content: [{ type: "tool_use", id: "toolu_0", name: FLAT, input: { code: "1" } }] },
			],
		};
		const after = (await runtime.emit("before_provider_request", { payload })) as typeof payload;
		expect(after.tools.map((value) => value.name)).toEqual(["Read", ALIAS]);
		expect((after.messages[1].content as Array<{ name: string }>)[0].name).toBe(ALIAS);
	});
});
