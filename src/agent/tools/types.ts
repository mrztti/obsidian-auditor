import type { FunctionDeclaration } from '@google/genai';
import type AuditorPlugin from '../../main';
import type { ControlStore } from '../controlStore';
import type { AgentMemoryStore } from '../memory';
import type { DraftStore } from '../draftStore';
import type { EvidenceLedger } from '../evidenceLedger';
import type { AgentHost, AgentPlan, DraftStage } from '../types';
import type { StepUsage } from '../usage';

export interface ToolContext {
	plugin: AuditorPlugin;
	/** Which `RoleAgent` instance is running this tool call (e.g. "chat", "worker-1241"). */
	agentId: string;
	controls: ControlStore;
	/** The shared, unscoped agent memory (`recall_memory`/`remember_fact`). */
	memory: AgentMemoryStore;
	/** Set for a per-control worker: it may only draft (and the Reviewer may only propose) these controls. Null for the chat agent. */
	scopeControls: string[] | null;
	host: AgentHost;
	getPlan(): AgentPlan | null;
	setPlan(plan: AgentPlan): void;
	/** Everything this task has retrieved, under short ids — see `EvidenceLedger`. */
	ledger: EvidenceLedger;
	/** The chat session's QA-checked drafts — see `DraftStore`. */
	drafts: DraftStore;
	/** The user's own instructions for one control in this task (a queue note, reviewer notes) — highest precedence in drafting. */
	itemInstructions(controlNumber: string): string;
	/** Runs per-control workers and the review of their drafts — only the chat agent has one (see `draft_controls`). */
	drafting: DraftingService | null;
	/** Whether Burn Mode (the boosted model) applies to a quality-sensitive call made right now — tools making their own model calls (drafting, QA) use the boosted model when true. */
	isBurnActive(): boolean;
	/**
	 * Records usage for a model call a TOOL made itself (e.g. `prepare_control_conclusion`'s own
	 * drafting and QA calls) — same accounting as the agent's own turns.
	 */
	recordUsage(meta: { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number } | undefined): StepUsage;
	/**
	 * Wraps a tool's own model call with the same bounded-backoff-then-ask-the-user recovery a
	 * transient provider-capacity error gets in the main loop.
	 */
	callWithRecovery<T>(fn: () => Promise<T>): Promise<T>;
}

/** What `draft_controls` needs from the drafting runner — kept as an interface so tools never import the runner itself. */
export interface DraftingService {
	run(request: DraftingRequest, ctx: ToolContext): Promise<DraftingOutcome>;
}

export interface DraftingRequest {
	/** `onlyAsNeeded`: the stages are those the instructions MAY concern — the worker writes only the ones they actually require changing (the Reviewer's notes). */
	items: { controlNumber: string; stages: DraftStage[]; instructions: string; onlyAsNeeded?: boolean }[];
	/** Guidance from the user that applies to every item. */
	guidance: string;
}

export interface DraftingOutcome {
	/** Plain-language result, one line per control, for the agent's final answer. */
	summary: string;
	saved: string[];
	rejected: { key: string; comment: string }[];
	notProposed: { key: string; reason: string }[];
	stopped: boolean;
}

export interface ToolResult {
	/** Sent back to the model. */
	output: Record<string, unknown>;
	/** One line shown in the chat's activity log. */
	summary: string;
	ok?: boolean;
	/** Ends the agent's turn after this tool (used by `ask_user`, `finish_control`). */
	terminal?: boolean;
}

export interface AgentTool {
	declaration: FunctionDeclaration;
	/** Safe to run at the same time as other parallel-safe calls from the same model turn (reads, searches, drafting) — never set for anything that asks the user or writes. */
	parallelSafe?: boolean;
	/** Short present-tense description of this call for the activity log, e.g. "Looking up controls: access review". */
	label(args: Record<string, unknown>): string;
	run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

export function clampInt(v: unknown, fallback: number, min: number, max: number): number {
	const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
	return Math.min(max, Math.max(min, n));
}

export function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}… [truncated ${text.length - max} chars]` : text;
}
