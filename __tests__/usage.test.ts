import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import piClaudeCodeUse, { _test } from "../extensions/index.js";

type Handler = (event: Record<string, unknown>, ctx: ExtensionContext) => unknown | Promise<unknown>;

const EXTRA_USAGE =
	'400 {"type":"error","error":{"type":"invalid_request_error","message":"You\'re out of extra usage. Add more at claude.ai/settings/usage and keep going."}}';
const RESET = 1_793_000_000;
let scratch: string;

function headers(values: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(values).map(([key, value]) => [`anthropic-ratelimit-unified-${key}`, value]),
	);
}

async function createRuntime({ provider = "anthropic", oauth = true } = {}) {
	const handlers = new Map<string, Handler>();
	const ui = { setStatus: vi.fn(), notify: vi.fn() };
	const api = {
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		registerMarkdownTransformer: vi.fn(),
		registerTool: vi.fn(),
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: vi.fn(),
	};
	const ctx = {
		cwd: scratch,
		hasUI: true,
		ui,
		model: { provider, id: "claude-test" },
		modelRegistry: { isUsingOAuth: () => oauth },
	} as unknown as ExtensionContext;
	const emit = async (name: string, event: Record<string, unknown> = {}) => {
		const handler = handlers.get(name);
		if (!handler) throw new Error(`Missing handler: ${name}`);
		return handler({ type: name, ...event }, ctx);
	};
	await piClaudeCodeUse(api as unknown as ExtensionAPI);
	await emit("session_start");
	const respond = (values: Record<string, string>, status = 200) =>
		emit("after_provider_response", { status, headers: headers(values) });
	const end = async (errorMessage: string) => {
		const message = { role: "assistant", content: [], stopReason: "error", errorMessage, timestamp: 1 };
		const result = (await emit("message_end", { message })) as { message: { errorMessage: string } } | undefined;
		return result?.message.errorMessage;
	};
	return { ui, respond, end, emit };
}

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "ccu-usage-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(scratch, "agent"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(scratch, { recursive: true, force: true });
});

describe("parseUsageHeaders", () => {
	it("reads the unified windows case-insensitively", () => {
		const snapshot = _test.parseUsageHeaders({
			"Anthropic-Ratelimit-Unified-5h-Utilization": "0.42",
			"anthropic-ratelimit-unified-5h-reset": String(RESET),
			"anthropic-ratelimit-unified-7d-utilization": "0.131",
			"anthropic-ratelimit-unified-status": "allowed",
		});
		expect(snapshot).toMatchObject({
			status: "allowed",
			fiveHour: { utilization: 0.42, resetsAt: RESET },
			sevenDay: { utilization: 0.131 },
		});
		expect(_test.formatUsageStatus(snapshot as NonNullable<typeof snapshot>)).toBe("Claude 5h 42% · 7d 13%");
	});

	it("shows only the windows a live response carries", () => {
		const live = {
			"anthropic-ratelimit-unified-7d-reset": "1794006000",
			"anthropic-ratelimit-unified-7d-status": "allowed",
			"anthropic-ratelimit-unified-7d-utilization": "0.3",
			"anthropic-ratelimit-unified-fallback-percentage": "0.5",
			"anthropic-ratelimit-unified-overage-disabled-reason": "org_level_disabled",
			"anthropic-ratelimit-unified-overage-status": "rejected",
			"anthropic-ratelimit-unified-representative-claim": "seven_day",
			"anthropic-ratelimit-unified-reset": "1794006000",
			"anthropic-ratelimit-unified-status": "allowed",
		};
		const snapshot = _test.parseUsageHeaders(live);
		expect(snapshot?.fiveHour).toBeUndefined();
		expect(_test.formatUsageStatus(snapshot as NonNullable<typeof snapshot>)).toBe("Claude 7d 30%");
		expect(_test.explainExtraUsageError(EXTRA_USAGE, snapshot)).toContain("not used up (7d 30%)");
	});

	it("ignores responses without unified headers and malformed numbers", () => {
		expect(_test.parseUsageHeaders({ "content-type": "text/event-stream" })).toBeUndefined();
		expect(_test.parseUsageHeaders(headers({ "5h-utilization": "n/a" }))).toBeUndefined();
	});
});

describe("usage footer", () => {
	it("shows the windows for Anthropic OAuth responses", async () => {
		const runtime = await createRuntime();
		await runtime.respond({ "5h-utilization": "0.5", "7d-utilization": "0.2", status: "allowed" });
		expect(runtime.ui.setStatus).toHaveBeenLastCalledWith("claude-code-use", "Claude 5h 50% · 7d 20%");
		expect(runtime.ui.notify).not.toHaveBeenCalled();
	});

	it("stays silent for API-key and non-Anthropic sessions", async () => {
		for (const options of [{ oauth: false }, { provider: "openai" }]) {
			const runtime = await createRuntime(options);
			await runtime.respond({ "5h-utilization": "0.5", status: "allowed" });
			expect(runtime.ui.setStatus).not.toHaveBeenCalledWith("claude-code-use", expect.any(String));
		}
	});

	it("warns once per window when a rejected plan limit is served from extra usage", async () => {
		const runtime = await createRuntime();
		const billed = {
			"5h-utilization": "1.0",
			status: "rejected",
			"overage-status": "allowed",
			reset: String(RESET),
		};
		await runtime.respond(billed);
		await runtime.respond(billed);
		expect(runtime.ui.setStatus).toHaveBeenLastCalledWith("claude-code-use", "Claude 5h 100% · EXTRA USAGE");
		expect(runtime.ui.notify).toHaveBeenCalledTimes(1);
		expect(runtime.ui.notify).toHaveBeenCalledWith(expect.stringContaining("extra usage"), "warning");
		await runtime.respond({ ...billed, reset: String(RESET + 18_000) });
		expect(runtime.ui.notify).toHaveBeenCalledTimes(2);
	});
});

describe("out of extra usage diagnosis", () => {
	it("blames the request fingerprint when the plan windows have room", async () => {
		const runtime = await createRuntime();
		await runtime.respond({ "5h-utilization": "0.3", "7d-utilization": "0.1", status: "allowed" });
		const error = await runtime.end(EXTRA_USAGE);
		expect(error?.startsWith(EXTRA_USAGE)).toBe(true);
		expect(error).toContain("not used up (5h 30%, 7d 10%)");
		expect(error).toContain("third-party usage");
	});

	it("names an exhausted plan window as the cause", async () => {
		const runtime = await createRuntime();
		await runtime.respond(
			{ "5h-utilization": "1.0", status: "rejected", "representative-claim": "five_hour", reset: String(RESET) },
			400,
		);
		const error = await runtime.end(EXTRA_USAGE);
		expect(error).toContain("subscription window is used up (five_hour)");
		expect(error).not.toContain("third-party");
	});

	it("keeps the error non-retryable for Pi", async () => {
		const { isRetryableAssistantError } = await import("@earendil-works/pi-ai/compat");
		const runtime = await createRuntime();
		await runtime.respond({ "5h-utilization": "1.0", status: "rejected" });
		const errorMessage = (await runtime.end(EXTRA_USAGE)) as string;
		expect(isRetryableAssistantError({ stopReason: "error", errorMessage } as never)).toBe(false);
	});

	it("leaves other errors, other sessions, and annotated errors untouched", async () => {
		const runtime = await createRuntime();
		expect(await runtime.end("529 overloaded")).toBeUndefined();
		const annotated = (await runtime.end(EXTRA_USAGE)) as string;
		expect(await runtime.end(annotated)).toBeUndefined();
		const apiKey = await createRuntime({ oauth: false });
		expect(await apiKey.end(EXTRA_USAGE)).toBeUndefined();
	});

	it("forgets the previous session's windows", async () => {
		const runtime = await createRuntime();
		await runtime.respond({ "5h-utilization": "1.0", status: "rejected" });
		await runtime.emit("session_start");
		expect(runtime.ui.setStatus).toHaveBeenLastCalledWith("claude-code-use", undefined);
		expect(await runtime.end(EXTRA_USAGE)).toContain("No plan window data was seen yet");
	});
});
