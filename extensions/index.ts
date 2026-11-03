import { appendFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { rewritePromptText, rewriteSystemField, rewriteSystemPrompts } from "./prompt.js";
import { isPlainObject, isToolAliasingEnabled, lower } from "./shared.js";
import { createToolAliasing } from "./tool-aliases/index.js";
import {
	collectToolNames,
	filterAndRemapTools,
	remapMessageToolNames,
	remapToolChoice,
	transformToolPayload,
} from "./tool-aliases/payload.js";
import {
	deriveAliasBase,
	deriveServerSegment,
	extractToolAliasPairs,
	loadToolAliases,
	registerMcpAliases,
	reserveAliasName,
	sanitizeAliasSegment,
	syncAliasActivation,
	unaliasStreamedToolUse,
	unaliasToolCalls,
} from "./tool-aliases/registry.js";
import { sanitizeResultText, truncateCodePoints, unaliasDisplayedProse } from "./tool-aliases/render.js";
import {
	activationState,
	aliasAssignments,
	aliasExactNames,
	aliasSourceMeta,
	autoActivatedAliases,
	CORE_TOOL_NAMES,
	FLAT_TO_MCP,
	MCP_TO_FLAT,
	refreshAliasMap,
	registeredAliasRoutes,
	registeredMcpAliases,
} from "./tool-aliases/state.js";
import { createUsageMonitor, explainExtraUsageError, formatUsageStatus, parseUsageHeaders } from "./usage.js";

// ============================================================================
// Debug logging
// ============================================================================

const debugLogPath = process.env.PI_CLAUDE_CODE_USE_DEBUG_LOG;

function writeDebugLog(payload: unknown): void {
	if (!debugLogPath) return;
	try {
		appendFileSync(debugLogPath, `${new Date().toISOString()}\n${JSON.stringify(payload, null, 2)}\n---\n`, "utf-8");
	} catch {
		// Debug logging must never break actual requests
	}
}

// ============================================================================
// Payload transform
// ============================================================================

interface TransformOptions {
	/** Alias tools as well (tool aliasing enabled). */
	aliasTools?: boolean;
	/** Active tool names, used to hide aliases whose source Pi left undeclared. */
	activeToolNames?: readonly string[];
}

/** Rewrite an Anthropic OAuth request. Returns a new payload; the input is not mutated. */
function transformPayload(raw: Record<string, unknown>, options: TransformOptions = {}): Record<string, unknown> {
	const payload = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
	rewriteSystemPrompts(payload);
	if (options.aliasTools) transformToolPayload(payload, options.activeToolNames);
	return payload;
}

// ============================================================================
// Extension entry point
// ============================================================================

function isAnthropicOAuth(ctx: ExtensionContext): boolean {
	const model = ctx.model;
	return model?.provider === "anthropic" && ctx.modelRegistry.isUsingOAuth(model);
}

export default async function piClaudeCodeUse(pi: ExtensionAPI): Promise<void> {
	const aliasing = createToolAliasing(pi);
	const usage = createUsageMonitor();
	// Decided per session from the env var and config; resolved on first use when
	// a hook runs before session_start.
	let aliasingEnabled: boolean | undefined;
	const isAliasingEnabled = (cwd: unknown): boolean => {
		aliasingEnabled ??= isToolAliasingEnabled(typeof cwd === "string" ? cwd : process.cwd());
		return aliasingEnabled;
	};

	pi.on("session_start", async (_event, ctx) => {
		aliasingEnabled = undefined;
		usage.reset(ctx);
		if (isAliasingEnabled(ctx.cwd)) aliasing.refresh(ctx.cwd);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		if (!isAliasingEnabled(ctx.cwd)) return;
		aliasing.refresh(ctx.cwd);
		aliasing.syncActivation(isAnthropicOAuth(ctx));
	});

	pi.on("after_provider_response", (event, ctx) => {
		if (isAnthropicOAuth(ctx)) usage.onResponse(event.headers, ctx);
	});

	// MCP alias → flat name while the response streams, before Pi builds the
	// live tool row, so the source tool's renderers draw it.
	pi.on("provider_stream_event", (event, ctx) => {
		if (event.provider !== "anthropic" || !isAliasingEnabled(ctx.cwd)) return;
		aliasing.unaliasStreamEvent(event.data);
	});

	// MCP alias → flat canonical name before the agent loop resolves the tool.
	// Fallback for messages whose stream rewrite did not apply.
	// Also appends a diagnosis to Anthropic "out of extra usage" errors.
	pi.on("message_end", async (event, ctx) => {
		let message: unknown = event.message;
		if (isAliasingEnabled(ctx.cwd)) message = aliasing.unaliasMessage(message) ?? message;
		if (isAnthropicOAuth(ctx)) message = usage.explainError(message) ?? message;
		return message === event.message ? undefined : { message: message as typeof event.message };
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!isAnthropicOAuth(ctx)) return undefined;
		if (!isPlainObject(event.payload)) return undefined;

		const enabled = isAliasingEnabled(ctx.cwd);
		const aliasTools = enabled && process.env.PI_CLAUDE_CODE_USE_DISABLE_TOOL_FILTER !== "1";
		if (enabled) {
			// Catch tools registered by other extensions' before_agent_start handlers
			// that ran after ours, so their aliases exist on the first turn.
			try {
				aliasing.refresh(typeof ctx.cwd === "string" ? ctx.cwd : undefined);
			} catch {
				// Alias refresh must never break the actual request.
			}
		}

		writeDebugLog({ stage: "before", payload: event.payload });
		const transformed = transformPayload(event.payload, {
			aliasTools,
			activeToolNames: aliasTools ? pi.getActiveTools() : [],
		});
		writeDebugLog({ stage: "after", payload: transformed });
		return transformed;
	});
}

// ============================================================================
// Test exports
// ============================================================================

export const _test = {
	CORE_TOOL_NAMES,
	MCP_TO_FLAT,
	FLAT_TO_MCP,
	aliasAssignments,
	aliasExactNames,
	aliasSourceMeta,
	autoActivatedAliases,
	registeredAliasRoutes,
	collectToolNames,
	deriveAliasBase,
	deriveServerSegment,
	explainExtraUsageError,
	extractToolAliasPairs,
	filterAndRemapTools,
	formatUsageStatus,
	getLastManagedToolList: () => activationState.lastManagedToolList,
	isPlainObject,
	isToolAliasingEnabled,
	loadToolAliases,
	lower,
	parseUsageHeaders,
	refreshAliasMap,
	registerMcpAliases,
	registeredMcpAliases,
	remapMessageToolNames,
	remapToolChoice,
	reserveAliasName,
	rewritePromptText,
	rewriteSystemField,
	sanitizeAliasSegment,
	sanitizeResultText,
	truncateCodePoints,
	setLastManagedToolList: (v: string[] | undefined) => {
		activationState.lastManagedToolList = v;
	},
	syncAliasActivation,
	transformPayload,
	unaliasDisplayedProse,
	unaliasStreamedToolUse,
	unaliasToolCalls,
};
