import type { FunctionDeclaration } from '@google/genai';
import type AuditorPlugin from '../../main';
import type { ControlStore } from '../controlStore';
import type { AgentMemoryStore } from '../memory';
import type { AgentHost, AgentPlan, DraftStage } from '../types';
import type { StepUsage } from '../usage';

export interface ToolContext {
	plugin: AuditorPlugin;
	/** Which `RoleAgent` instance is running this tool call (e.g. "writer-1", "chat") — used by swarm-messaging tools (`request_evidence`/`request_standards`) to address themselves as the sender on `plugin.swarmBus`. */
	agentId: string;
	controls: ControlStore;
	/** This agent's own scoped memory (`recall_memory`/`remember_fact`) — the single chat agent's is `plugin.agentMemory` (unscoped); each swarm specialist gets its own. */
	memory: AgentMemoryStore;
	/** Set for the Reviewer's agent: it may only propose changes to these controls (one at a time), and every conclusion/rating change must have been drafted with `prepare_control_conclusion` and QA'd first. Null for every other agent. */
	scopeControls: string[] | null;
	host: AgentHost;
	getPlan(): AgentPlan | null;
	setPlan(plan: AgentPlan): void;
	/** Whether this run has looked at any *current* evidence (the "evidence" or "interviewEvidence" indexes) — as opposed to reference reports, which are style-only. Checked before a conclusion/rating change is allowed to be proposed. */
	hasCurrentEvidence(): boolean;
	markCurrentEvidence(): void;
	/** Whether `qa_review_conclusion` (or `qa_review_conclusions_batch`) has passed for this exact (control, stage) in this run — required before propose_control_changes accepts a change to that stage's conclusion/rating. */
	hasQaReview(controlNumber: string, stage: DraftStage): boolean;
	/** Whether `prepare_control_conclusion` produced a draft for this exact (control, stage) in this run. */
	hasDraft(controlNumber: string, stage: DraftStage): boolean;
	markDraft(controlNumber: string, stage: DraftStage): void;
	markQaReview(controlNumber: string, stage: DraftStage): void;
	/** Whether Burn Mode (the boosted model) is active for the step currently in progress — a tool that produces a reviewable proposal tags it with this, so the UI can frame it accordingly. Also decides which price tier `recordUsage` bills a tool's own model call at. */
	isBurnActive(): boolean;
	/**
	 * Records usage for a model call a TOOL made itself (e.g. `prepare_control_conclusion`'s own
	 * drafting call) — same accounting as the agent's own turns (attributed to the current plan
	 * step, tiered by Burn Mode, added to the run/session totals, and surfaced as a `usage` event),
	 * just invoked from inside a tool instead of the main loop. Returns the computed record so the
	 * tool can echo it back to the model (see `PreparedConclusion.usage`).
	 */
	recordUsage(meta: { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number } | undefined): StepUsage;
	/**
	 * Wraps a tool's own model call (e.g. the Gemini request inside `prepare_control_conclusion`)
	 * with the same bounded-backoff-then-ask-the-user recovery a transient provider-capacity error
	 * gets in the main loop (FR-4.2) — so a tool-initiated call is just as resilient as the agent's
	 * own turns, without each tool reimplementing retry logic. Rejects normally for anything that
	 * isn't a retryable provider error, or if the user chooses to stop when asked.
	 */
	callWithRecovery<T>(fn: () => Promise<T>): Promise<T>;
}

export interface ToolResult {
	/** Sent back to the model. */
	output: Record<string, unknown>;
	/** One line shown in the chat's activity log. */
	summary: string;
	ok?: boolean;
	/** Ends the agent's turn after this tool (used by `ask_user`). */
	terminal?: boolean;
}

export interface AgentTool {
	declaration: FunctionDeclaration;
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
