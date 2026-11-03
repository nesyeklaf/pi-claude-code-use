import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./shared.js";

// Passive view of the Claude subscription windows Anthropic reports on every
// OAuth response (`anthropic-ratelimit-unified-*` headers), plus a diagnosis
// for "You're out of extra usage" errors. Sends no requests of its own and
// never touches credentials.

const HEADER_PREFIX = "anthropic-ratelimit-unified-";
const STATUS_KEY = "claude-code-use";
const EXTRA_USAGE_ERROR = /out of extra usage|draws? from your extra usage/i;
const NOTE_PREFIX = "[pi-claude-code-use]";

export interface UsageWindow {
	/** 0..1 share of the window used. */
	utilization: number;
	/** Unix seconds. */
	resetsAt?: number;
}

export interface UsageSnapshot {
	status?: string;
	overageStatus?: string;
	representativeClaim?: string;
	resetsAt?: number;
	fiveHour?: UsageWindow;
	sevenDay?: UsageWindow;
}

function finite(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function readWindow(headers: Map<string, string>, name: string): UsageWindow | undefined {
	const utilization = finite(headers.get(`${HEADER_PREFIX}${name}-utilization`));
	if (utilization === undefined) return undefined;
	return { utilization, resetsAt: finite(headers.get(`${HEADER_PREFIX}${name}-reset`)) };
}

/** Parse the unified subscription headers; undefined when the response carries none. */
export function parseUsageHeaders(raw: Record<string, string>): UsageSnapshot | undefined {
	const headers = new Map<string, string>();
	for (const [name, value] of Object.entries(raw)) {
		if (typeof value === "string") headers.set(name.toLowerCase(), value);
	}
	const snapshot: UsageSnapshot = {
		status: headers.get(`${HEADER_PREFIX}status`),
		overageStatus: headers.get(`${HEADER_PREFIX}overage-status`),
		representativeClaim: headers.get(`${HEADER_PREFIX}representative-claim`),
		resetsAt: finite(headers.get(`${HEADER_PREFIX}reset`)),
		fiveHour: readWindow(headers, "5h"),
		sevenDay: readWindow(headers, "7d"),
	};
	const empty = Object.values(snapshot).every((value) => value === undefined);
	return empty ? undefined : snapshot;
}

/** Anthropic reports "rejected" plan limits that are still served, and billed, from extra usage. */
export function isServedFromExtraUsage(snapshot: UsageSnapshot): boolean {
	return snapshot.status === "rejected" && snapshot.overageStatus === "allowed";
}

function isPlanExhausted(snapshot: UsageSnapshot): boolean {
	return (
		snapshot.status === "rejected" ||
		(snapshot.fiveHour?.utilization ?? 0) >= 1 ||
		(snapshot.sevenDay?.utilization ?? 0) >= 1
	);
}

function percent(window: UsageWindow): string {
	return `${Math.round(window.utilization * 100)}%`;
}

/** Anthropic only sends the windows that currently matter, e.g. just 7d. */
function windowList(snapshot: UsageSnapshot): string[] {
	const windows: string[] = [];
	if (snapshot.fiveHour) windows.push(`5h ${percent(snapshot.fiveHour)}`);
	if (snapshot.sevenDay) windows.push(`7d ${percent(snapshot.sevenDay)}`);
	return windows;
}

function clock(unixSeconds: number | undefined): string | undefined {
	if (unixSeconds === undefined) return undefined;
	return new Date(unixSeconds * 1000).toLocaleString(undefined, {
		weekday: "short",
		hour: "2-digit",
		minute: "2-digit",
	});
}

export function formatUsageStatus(snapshot: UsageSnapshot): string {
	const windows = windowList(snapshot);
	const parts = [windows.length > 0 ? `Claude ${windows.join(" · ")}` : "Claude"];
	if (isServedFromExtraUsage(snapshot)) parts.push("EXTRA USAGE");
	else if (snapshot.status && snapshot.status !== "allowed") parts.push(snapshot.status);
	return parts.join(" · ");
}

/** Explain an Anthropic "out of extra usage" error from the last subscription snapshot. */
export function explainExtraUsageError(errorMessage: string, snapshot: UsageSnapshot | undefined): string | undefined {
	if (!EXTRA_USAGE_ERROR.test(errorMessage)) return undefined;
	if (snapshot && isPlanExhausted(snapshot)) {
		const reset = clock(snapshot.resetsAt ?? snapshot.fiveHour?.resetsAt);
		const claim = snapshot.representativeClaim ? ` (${snapshot.representativeClaim})` : "";
		return `${NOTE_PREFIX} billing: the Claude subscription window is used up${claim}${reset ? `, it resets ${reset}` : ""}. Anthropic words this as "out of extra usage" because no extra usage is available.`;
	}
	const windows = snapshot ? windowList(snapshot) : [];
	const seen = snapshot
		? `The plan windows were not used up${windows.length > 0 ? ` (${windows.join(", ")})` : ""}, so`
		: "No plan window data was seen yet, but most likely";
	return `${NOTE_PREFIX} billing: ${seen} Anthropic classified this request as third-party usage. Likely causes are a Pi-identifying phrase in the system prompt or a flat tool name: keep tool aliasing on (PI_CLAUDE_CODE_USE_TOOL_ALIASES, "toolAliasing") and capture the payload with PI_CLAUDE_CODE_USE_DEBUG_LOG=<file>.`;
}

export interface UsageMonitor {
	/** Record the headers of an Anthropic OAuth response and refresh the footer status. */
	onResponse(headers: Record<string, string>, ctx: ExtensionContext): void;
	/** Returns the message with a diagnosis appended to an "out of extra usage" error, or undefined. */
	explainError(message: unknown): unknown;
	reset(ctx: ExtensionContext): void;
}

export function createUsageMonitor(): UsageMonitor {
	let last: UsageSnapshot | undefined;
	let warnedOverageReset: number | undefined | null = null;

	return {
		onResponse(headers, ctx) {
			const snapshot = parseUsageHeaders(headers);
			if (!snapshot) return;
			last = snapshot;
			if (!ctx.hasUI) return;
			ctx.ui.setStatus(STATUS_KEY, formatUsageStatus(snapshot));
			if (isServedFromExtraUsage(snapshot) && warnedOverageReset !== snapshot.resetsAt) {
				warnedOverageReset = snapshot.resetsAt;
				const reset = clock(snapshot.resetsAt);
				ctx.ui.notify(
					`Claude plan limit reached: Anthropic now bills these requests to extra usage${reset ? ` until ${reset}` : ""}. Turn extra usage off at claude.ai/settings/usage to stop instead.`,
					"warning",
				);
			}
		},
		explainError(message) {
			if (!isPlainObject(message) || message.role !== "assistant" || message.stopReason !== "error") return undefined;
			const errorMessage = message.errorMessage;
			if (typeof errorMessage !== "string" || errorMessage.includes(NOTE_PREFIX)) return undefined;
			const note = explainExtraUsageError(errorMessage, last);
			return note ? { ...message, errorMessage: `${errorMessage}\n\n${note}` } : undefined;
		},
		reset(ctx) {
			last = undefined;
			warnedOverageReset = null;
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		},
	};
}
