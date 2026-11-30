import { ApiError, type Content, type Part } from '@google/genai';
import type AuditorPlugin from '../main';
import { ControlStore } from './controlStore';
import { DraftStore } from './draftStore';
import { EvidenceLedger } from './evidenceLedger';
import type { AgentMemoryStore } from './memory';
import type { AgentTool, DraftingService, ToolContext, ToolResult } from './tools/types';
import type { AgentHost, AgentPlan, ContextStatus, ContextUsageSnapshot, ExecutionSnapshot } from './types';
import { computeStepUsage, sumUsage, type ModelTier, type StepUsage } from './usage';

/**
 * The run pauses for a routine checkpoint every this many completed steps (FR-4.1) — this is the
 * limit that used to simply cut a run off; now it is a resumable pause instead. See
 * `AgentHost.requestCheckpoint`.
 */
const CHECKPOINT_INTERVAL = 30;
/** True hard stop, far beyond anything a normal task (even one the user keeps approving checkpoints through) should reach — the last-resort guard against a genuinely runaway loop. */
const ABSOLUTE_MAX_ITERATIONS = CHECKPOINT_INTERVAL * 10;
/** How many times a retryable provider error (503/overloaded/rate-limited) is retried silently, with backoff, before the user is asked (FR-4.2). */
const MAX_AUTO_RETRIES = 2;
/** Backoff before each silent auto-retry, in ms — the last value repeats if `MAX_AUTO_RETRIES` is raised beyond this list's length. */
const AUTO_BACKOFF_MS = [1000, 3000];
/** How many times the agent is pushed back to work when it stops with plan steps still open. */
const MAX_PLAN_NUDGES = 2;
/** Tool results from earlier turns larger than this are elided to keep the running context small. */
const COMPACT_THRESHOLD_CHARS = 1500;

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Thrown to unwind out of a model call (however deeply nested inside a tool) when the user chooses to stop while being asked to recover from a provider error — caught once, at the top of `run()`, and turned into the same clean "Stopped." finish a mid-run Stop click produces. */
class StoppedDuringRecovery extends Error {}

/**
 * Whether `e` is the kind of transient provider-capacity error FR-4.2 is about — Gemini's own
 * 503 UNAVAILABLE being the primary case, generalized slightly to the other common
 * capacity/rate-limit signals the SDK can surface the same way. Never matches a genuine request
 * error (bad input, auth, etc.) — those should still fail immediately, not retry.
 */
function isRetryableProviderError(e: unknown): boolean {
	if (e instanceof ApiError) return e.status === 503 || e.status === 429;
	const msg = e instanceof Error ? e.message : String(e);
	return /\b(503|429)\b|\bUNAVAILABLE\b|\bRESOURCE_EXHAUSTED\b|overloaded|rate.?limit/i.test(msg);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

/** Tool responses whose most recent occurrence is never elided by compaction — they carry rejected-review comments, QA findings or unresolved issues that FR-6.4 explicitly requires compaction to preserve. */
const CRITICAL_TOOL_NAMES = new Set(['propose_control_changes', 'prepare_control_conclusion', 'draft_controls', 'find_evidence']);
/** The most recent this many `Content` entries are never touched by compaction, regardless of size — "current execution state" per FR-6.4. */
const PRESERVE_RECENT_ENTRIES = 6;
/** A soft-limit pass (cost control, not an emergency) is far gentler than a real overflow pass: it keeps this many recent entries intact and only stubs genuinely huge older results, so the agent never loses what it just read. */
const SOFT_PRESERVE_RECENT_ENTRIES = 40;
const SOFT_COMPACT_THRESHOLD_CHARS = 8000;

/** Rough token estimate (chars / 4) for the whole history — used right after a compaction pass, before the next real model call reports an authoritative `promptTokenCount`. */
function estimateTokens(history: Content[]): number {
	let chars = 0;
	for (const c of history) {
		for (const p of c.parts ?? []) {
			if (p.text) chars += p.text.length;
			if (p.functionCall) chars += JSON.stringify(p.functionCall.args ?? {}).length;
			if (p.functionResponse) chars += JSON.stringify(p.functionResponse.response ?? {}).length;
		}
	}
	return Math.ceil(chars / 4);
}

function contextStatusFor(percentUsed: number, thresholdPercent: number): ContextStatus {
	if (percentUsed >= thresholdPercent) return 'compaction_required';
	if (percentUsed >= thresholdPercent - 10) return 'approaching';
	return 'normal';
}

export interface RoleAgentOptions {
	/** Stable id for this agent instance (e.g. "chat", "worker-1241") — used for diagnostics/logging. */
	agentId: string;
	tools: AgentTool[];
	systemPrompt: string;
	/** This agent's own scoped memory — see `ToolContext.memory`. */
	memory: AgentMemoryStore;
	/** The chat session's draft store, shared with its workers. A private one is created when omitted. */
	drafts?: DraftStore;
	/** A per-control worker: no plan is required (the runner shows progress), and Burn Mode applies to its quality-sensitive tool calls (drafting, QA) rather than to plan steps. */
	planless?: boolean;
	/** The chat agent's drafting runner — see `draft_controls`. */
	drafting?: DraftingService | null;
	/** The user's own instructions for one control in this task — see `ToolContext.itemInstructions`. */
	itemInstructions?: (controlNumber: string) => string;
}

/**
 * The tool-using agentic loop behind both the chat agent and the per-control workers, each with its
 * own tool set and system prompt. Holds the conversation across turns; each `run` drives the
 * model ⇄ tools loop until the model stops calling tools, a terminal tool ends it (ask_user,
 * finish_control), it is stopped, or it hits the iteration cap. Independent parallel-safe tool
 * calls from one model turn run concurrently.
 *
 * No step here ever triggers an extra model call purely to summarize what a previous step did —
 * `update_plan` is pure bookkeeping (no model call of its own; see tools/plan.ts), and the "FINISH
 * with a short summary" the system prompt asks for is the model's own final text on the turn that
 * already ends the run, not a separate round-trip. A summary only ever costs tokens as part of a
 * call the model was making anyway (research, drafting, QA) — never on its own.
 */
export class RoleAgent {
	readonly agentId: string;
	private tools: AgentTool[];
	private toolsByName: Map<string, AgentTool>;
	private systemPrompt: string;
	private memory: AgentMemoryStore;
	/** When set, drafting and proposing are limited to these controls — see `ToolContext.scopeControls`. */
	private scopeControls: string[] | null = null;
	/** Everything retrieved in the current task, under short ids — fresh per task (see `startNewTask`/`reset`). */
	private ledger = new EvidenceLedger();
	private drafts: DraftStore;
	private planless: boolean;
	private drafting: DraftingService | null;
	private itemInstructions: (controlNumber: string) => string;
	private history: Content[] = [];
	private plan: AgentPlan | null = null;
	private controls: ControlStore;
	private steering: string[] = [];
	private stopped = false;
	private running = false;
	private toolCallId = 0;
	/** Every model call's usage this chat session, across every run — only cleared by `reset()` (a new chat), never by a single `run()`, so the session total in the UI stays meaningful across follow-up messages. */
	private sessionUsage: StepUsage[] = [];
	/** Incremented once per loop iteration across every run in this chat session (not reset per `run()`) — gives `lastCompactionStep` a meaningful, monotonic number to report. */
	private totalSteps = 0;
	private lastCompactionAt: string | null = null;
	private lastCompactionStep: number | null = null;
	/** Last few tool-call summaries, newest last — feeds `getSummary()`'s "recent actions" clause. Not reset per `run()`: a follow-up run's summary should still mention what the previous one just did. */
	private recentActivity: string[] = [];
	private lastFinalText = '';

	constructor(private plugin: AuditorPlugin, options: RoleAgentOptions) {
		this.agentId = options.agentId;
		this.tools = options.tools;
		this.toolsByName = new Map(options.tools.map((t) => [t.declaration.name ?? '', t]));
		this.systemPrompt = options.systemPrompt;
		this.memory = options.memory;
		this.controls = new ControlStore(plugin);
		this.drafts = options.drafts ?? new DraftStore();
		this.planless = options.planless ?? false;
		this.drafting = options.drafting ?? null;
		this.itemInstructions = options.itemInstructions ?? (() => '');
	}

	/** The text the last run ended with (its final answer, or `finish_control`'s summary). */
	get finalText(): string {
		return this.lastFinalText;
	}

	/** Records an exchange that happened outside this agent's own loop (e.g. a drafting-queue run), so a follow-up message has that context. */
	appendExchange(userText: string, modelText: string): void {
		if (this.running) return;
		this.history.push({ role: 'user', parts: [{ text: userText }] }, { role: 'model', parts: [{ text: modelText }] });
	}

	get isRunning(): boolean {
		return this.running;
	}

	/** One-paragraph status for the graph view's per-node summary panel: current objective/progress plus a few recent actions, in plain language rather than raw event data. */
	getSummary(): string {
		const plan = this.plan;
		if (!plan) {
			return this.running
				? 'Just started — no plan yet.'
				: this.lastFinalText
					? `Idle. Last result: ${this.lastFinalText}`
					: 'Idle. Nothing done yet.';
		}
		const steps = plan.steps;
		const done = steps.filter((s) => s.status === 'done').length;
		const current = steps.find((s) => s.status === 'in_progress');
		const stateText = this.running
			? current ? `currently working on "${current.title}"` : 'working'
			: 'idle';
		const recent = this.recentActivity.slice(-3).join('; ') || 'nothing yet';
		return `Objective: ${plan.objective || '(none stated)'}. ${done}/${steps.length} plan steps done, ${stateText}. Recent actions: ${recent}.`;
	}

	/** Restricts the next run(s) to these controls (null = unrestricted) — used by the Reviewer to force one control at a time. */
	setScope(controls: string[] | null): void {
		this.scopeControls = controls;
	}

	/** Starts a fresh task: clears the conversation, plan and snapshots but keeps the session's usage totals, so a multi-task session still reports one running total. */
	startNewTask(): void {
		this.history = [];
		this.plan = null;
		this.steering = [];
		this.controls.resetSnapshots();
		this.ledger = new EvidenceLedger();
	}

	/** Forgets the conversation and plan. */
	reset(): void {
		this.history = [];
		this.plan = null;
		this.steering = [];
		this.controls.resetSnapshots();
		this.ledger = new EvidenceLedger();
		this.sessionUsage = [];
		this.totalSteps = 0;
		this.lastCompactionAt = null;
		this.lastCompactionStep = null;
	}

	/** Asks the current run to end after its in-flight tool call. */
	stop(): void {
		this.stopped = true;
	}

	/** Queues a message the user typed mid-run; it is shown to the model before its next step. */
	steer(text: string): void {
		this.steering.push(text);
	}

	/**
	 * @param isBurnModeEnabled Read live before every model turn (not captured once), so flipping the
	 * chat's Burn Mode toggle mid-run takes effect on the very next turn rather than needing a new run.
	 */
	async run(userText: string, host: AgentHost, isBurnModeEnabled: () => boolean = () => false): Promise<void> {
		if (this.running) throw new Error(`${this.agentId} is already running.`);
		this.running = true;
		this.stopped = false;
		this.plan = null;
		// The evidence ledger and the draft store deliberately persist across messages in one conversation (reset in
		// startNewTask/reset): a follow-up like "propose the rest" must not force re-reading or re-drafting what is done.
		const softLimit = this.plugin.settings.softContextLimitTokens;
		if (softLimit > 0 && estimateTokens(this.history) > softLimit) this.compactForContext(true);
		this.controls.resetSnapshots();
		this.history.push({ role: 'user', parts: [{ text: userText }] });

		/** Recomputed once per model turn, just before calling it — whether the agent's OWN turn runs on the boosted model. */
		let burnActiveThisTurn = false;
		/** Whether tools' own quality-sensitive calls (drafting, QA) use the boosted model: the current plan step's burn flag, or — for a planless worker — Burn Mode itself. */
		const toolBurn = (): boolean => {
			if (this.plugin.settings.boostedModel.trim() === '' || !isBurnModeEnabled()) return false;
			return this.planless || burnActiveThisTurn;
		};
		/** Mirrors the `currentStep` computed at the top of each loop iteration — tools call `ctx.recordUsage` for their OWN model calls (e.g. `prepare_control_conclusion`), attributed to whatever step is current at that moment, same as the agent's own turns. */
		let currentStepId = '_setup';
		/** Every model call's usage for this one run — reset per `run()` call (unlike `sessionUsage`), so "this run" totals in the UI only ever cover the task just launched. */
		const runUsage: StepUsage[] = [];
		const recordUsage = (tier: ModelTier, meta: { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number } | undefined): StepUsage => {
			const record = computeStepUsage({
				stepId: currentStepId,
				modelTier: tier,
				inputTokens: meta?.promptTokenCount ?? 0,
				cachedInputTokens: meta?.cachedContentTokenCount,
				outputTokens: meta?.candidatesTokenCount ?? 0,
			}, this.plugin.settings);
			this.sessionUsage.push(record);
			runUsage.push(record);
			const step = this.plan?.steps.find((s) => s.id === currentStepId);
			if (step) step.usage = [...(step.usage ?? []), record];
			host.emit({ type: 'usage', stepId: currentStepId, usage: record, runTotals: sumUsage(runUsage), sessionTotals: sumUsage(this.sessionUsage) });
			return record;
		};
		/** Built from either a real `promptTokenCount` (after a model call) or a character estimate (right after compacting) — see `ContextUsageSnapshot`. */
		const buildContextSnapshot = (currentTokens: number, estimated: boolean): ContextUsageSnapshot => {
			const s = this.plugin.settings;
			const reservedTokens = s.reservedOutputTokens + s.reservedSystemToolTokens;
			const usableInputBudget = Math.max(1, s.baseModelMaxContextTokens - reservedTokens);
			const percentUsed = Math.round((currentTokens / usableInputBudget) * 1000) / 10;
			return {
				currentTokens,
				estimated,
				maxTokens: s.baseModelMaxContextTokens,
				usableInputBudget,
				reservedTokens,
				percentUsed,
				status: contextStatusFor(percentUsed, s.compactionThresholdPercent),
				lastCompactionAt: this.lastCompactionAt,
				lastCompactionStep: this.lastCompactionStep,
			};
		};
		/** Boxed (rather than a bare `let`) so reading `.status` after `emitContext` runs isn't narrowed away to the initializer's literal type by TS's closure analysis. */
		const contextState: { status: ContextUsageSnapshot['status']; tokens: number } = { status: 'normal', tokens: 0 };
		const emitContext = (currentTokens: number, estimated: boolean): ContextUsageSnapshot => {
			const snapshot = buildContextSnapshot(currentTokens, estimated);
			contextState.status = snapshot.status;
			contextState.tokens = currentTokens;
			host.emit({ type: 'context', scope: 'session', usage: snapshot });
			return snapshot;
		};

		/** Read fresh on every pause (checkpoint or error-recovery) — nothing here is reconstructed, it's the same plan/usage state the loop itself has been maintaining all along. */
		const buildSnapshot = (): ExecutionSnapshot => {
			const steps = this.plan?.steps ?? [];
			return {
				completed: steps.filter((s) => s.status === 'done').length,
				pending: steps.filter((s) => s.status === 'pending' || s.status === 'in_progress').length,
				failed: steps.filter((s) => s.status === 'failed').length,
				skipped: steps.filter((s) => s.status === 'skipped').length,
				runTotals: sumUsage(runUsage),
				sessionTotals: sumUsage(this.sessionUsage),
			};
		};

		/**
		 * Wraps one model call with bounded silent backoff, then — only if still failing — a plain,
		 * non-technical pause asking the user whether to keep trying (FR-4.2). Nothing the call's
		 * caller was holding onto is touched while this retries: it's the exact same `fn` re-invoked,
		 * not a restart of whatever produced its arguments.
		 */
		const withRecovery = async <T>(fn: () => Promise<T>): Promise<T> => {
			let attempt = 0;
			for (;;) {
				try {
					return await fn();
				} catch (e) {
					if (!isRetryableProviderError(e)) throw e;
					attempt++;
					if (attempt <= MAX_AUTO_RETRIES) {
						await delay(AUTO_BACKOFF_MS[attempt - 1] ?? AUTO_BACKOFF_MS[AUTO_BACKOFF_MS.length - 1] ?? 1000);
						continue;
					}
					const decision = await host.requestErrorRecovery({ ...buildSnapshot(), attempt });
					if (decision === 'stop') throw new StoppedDuringRecovery();
					attempt = 0; // give the next failure its own fresh bounded-backoff cycle before asking again
				}
			}
		};

		const ctx: ToolContext = {
			plugin: this.plugin,
			agentId: this.agentId,
			controls: this.controls,
			memory: this.memory,
			scopeControls: this.scopeControls,
			host,
			getPlan: () => this.plan,
			setPlan: (plan) => {
				this.plan = plan;
				host.emit({ type: 'plan', plan });
			},
			ledger: this.ledger,
			drafts: this.drafts,
			itemInstructions: (n) => this.itemInstructions(n),
			drafting: this.drafting,
			isBurnActive: toolBurn,
			recordUsage: (meta) => recordUsage(toolBurn() ? 'boosted' : 'base', meta),
			callWithRecovery: withRecovery,
		};
		const declarations = this.tools.map((t) => t.declaration);
		const systemPrompt = this.systemPrompt;
		let nudges = 0;
		let planEnforced = false;
		/** Context size right after the last soft-limit compaction (0 before any). */
		let softBaseline = 0;

		try {
			const unlimited = this.plugin.settings.disableAgentStepLimit;
			for (let iteration = 0; unlimited || iteration < ABSOLUTE_MAX_ITERATIONS; iteration++) {
				if (this.stopped) {
					this.history.push({ role: 'model', parts: [{ text: '(Stopped by the user.)' }] });
					host.emit({ type: 'final', text: 'Stopped.', askedUser: false, burn: false });
					return;
				}
				this.drainSteering();
				this.totalSteps++;

				// Context compaction (FR-6.4): triggered by the status computed from the LAST known token
				// count, before spending another model call — never interrupts the user, just a passive note.
				// Soft limit (cost control): fires once past the limit, then again only after the context has grown by
				// half the limit — compacting on every turn would keep stubbing out what the agent just read.
				const soft = this.plugin.settings.softContextLimitTokens;
				const softDue = soft > 0 && contextState.tokens > Math.max(soft, softBaseline + soft / 2);
				if (contextState.status === 'compaction_required' || softDue) {
					const { before, after, duplicatesRemoved, elided } = this.compactForContext(contextState.status !== 'compaction_required');
					if (softDue) softBaseline = after;
					if (duplicatesRemoved + elided > 0) {
						this.lastCompactionAt = new Date().toISOString();
						this.lastCompactionStep = this.totalSteps;
						host.emit({ type: 'compaction', beforeTokens: before, afterTokens: after, duplicatesRemoved, elided });
						emitContext(after, true);
					}
				}

				const currentStep = this.openPlanSteps().find((s) => s.status === 'in_progress');
				currentStepId = currentStep?.id ?? '_setup';
				const boostedModel = this.plugin.settings.boostedModel.trim();
				burnActiveThisTurn = !this.planless && isBurnModeEnabled() && !!currentStep?.burn && boostedModel !== '';
				// Routing turns (picking the next tool) think at the configured level; a Burn Mode turn gets the model's full default.
				const thinkingLevel = burnActiveThisTurn ? undefined : this.plugin.settings.agentThinkingLevel;
				const response = await withRecovery(() => this.plugin.geminiGenerate.agentStep(this.history, systemPrompt, declarations, burnActiveThisTurn ? boostedModel : undefined, thinkingLevel));
				const content = response.candidates?.[0]?.content;
				if (!content?.parts?.length) {
					throw new Error(response.promptFeedback?.blockReason ? `The model blocked the request (${response.promptFeedback.blockReason}).` : 'The model returned an empty response.');
				}
				this.history.push(content);

				if (response.usageMetadata) recordUsage(burnActiveThisTurn ? 'boosted' : 'base', response.usageMetadata);
				emitContext(response.usageMetadata?.promptTokenCount ?? estimateTokens(this.history), !response.usageMetadata?.promptTokenCount);

				const calls = response.functionCalls ?? [];
				const text = content.parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim();

				if (calls.length === 0) {
					const open = this.openPlanSteps();
					if (!this.planless && open.length > 0 && nudges < MAX_PLAN_NUDGES && !this.stopped) {
						nudges++;
						this.history.push({
							role: 'user',
							parts: [{ text: `[system] Your plan still has unfinished steps: ${open.map((s) => `"${s.title}"`).join(', ')}. If the objective is achieved, mark them done or skipped with update_plan and give your final answer. Otherwise continue working — do not stop early.` }],
						});
						if (text) host.emit({ type: 'note', text });
						continue;
					}
					this.lastFinalText = text || 'Done.';
					host.emit({ type: 'final', text: this.lastFinalText, askedUser: false, burn: burnActiveThisTurn });
					return;
				}

				if (text) host.emit({ type: 'note', text });

				// The user watches the plan, so the first tool use of a run must be update_plan: bounce anything else once.
				if (!this.planless && this.plan === null && !planEnforced && !calls.some((c) => c.name === 'update_plan') && this.toolsByName.has('update_plan')) {
					planEnforced = true;
					this.history.push({
						role: 'user',
						parts: calls.map((c) => ({ functionResponse: { id: c.id, name: c.name ?? '', response: { error: 'Not executed. Call update_plan first — with your objective and 3–7 steps, each with a non-empty title — then repeat this call.' } } })),
					});
					continue;
				}

				const runCall = async (call: (typeof calls)[number]): Promise<{ name: string; result: ToolResult }> => {
					const name = call.name ?? '';
					const args = call.args ?? {};
					const tool = this.toolsByName.get(name);
					const id = ++this.toolCallId;
					host.emit({ type: 'tool_start', id, name, label: tool ? tool.label(args) : `Unknown tool ${name}`, burn: toolBurn() });
					let result: ToolResult;
					if (!tool) {
						result = { ok: false, output: { error: `Unknown tool "${name}".` }, summary: `Unknown tool ${name}` };
					} else {
						try {
							result = await tool.run(args, ctx);
						} catch (e) {
							if (e instanceof StoppedDuringRecovery) throw e;
							console.error(`[Auditor] (${this.agentId}) tool failed`, name, e);
							result = { ok: false, output: { error: errorMessage(e) }, summary: `Failed: ${errorMessage(e)}` };
						}
					}
					host.emit({ type: 'tool_end', id, ok: result.ok !== false, summary: result.summary });
					this.recentActivity.push(result.summary);
					if (this.recentActivity.length > 5) this.recentActivity.shift();
					return { name, result };
				};

				// Consecutive parallel-safe calls from this turn (searches, reads, drafting) run together; anything that
				// asks the user or writes runs on its own, in order. Responses keep the order the model asked in.
				const results: { name: string; result: ToolResult }[] = [];
				for (let i = 0; i < calls.length;) {
					const isParallel = (c: (typeof calls)[number]) => this.toolsByName.get(c.name ?? '')?.parallelSafe === true;
					if (isParallel(calls[i]!)) {
						let j = i;
						while (j < calls.length && isParallel(calls[j]!)) j++;
						results.push(...await Promise.all(calls.slice(i, j).map(runCall)));
						i = j;
					} else {
						results.push(await runCall(calls[i]!));
						i++;
					}
				}
				this.history.push({
					role: 'user',
					parts: results.map(({ name, result }, i) => ({ functionResponse: { id: calls[i]!.id, name, response: result.output } })),
				});

				const terminal = results.find(({ result }) => result.terminal);
				if (terminal) {
					const question = typeof terminal.result.output.question === 'string' ? terminal.result.output.question : null;
					const text = question ?? (typeof terminal.result.output.summary === 'string' ? terminal.result.output.summary : terminal.result.summary);
					this.history.push({ role: 'model', parts: [{ text }] });
					this.lastFinalText = text;
					host.emit({ type: 'final', text, askedUser: question !== null, burn: burnActiveThisTurn });
					return;
				}

				// Routine checkpoint (FR-4.1): pause every CHECKPOINT_INTERVAL steps instead of just running out.
				// Nothing below is reset — the next loop iteration (on 'continue') picks up exactly where this left off.
				if (!unlimited && (iteration + 1) % CHECKPOINT_INTERVAL === 0) {
					const decision = await host.requestCheckpoint(buildSnapshot());
					if (decision === 'stop' || this.stopped) {
						this.history.push({ role: 'model', parts: [{ text: '(Stopped by the user at a checkpoint.)' }] });
						host.emit({ type: 'final', text: 'Stopped.', askedUser: false, burn: false });
						return;
					}
				}
			}
			host.emit({ type: 'error', message: `Stopped after ${ABSOLUTE_MAX_ITERATIONS} steps without finishing, well beyond the normal checkpoint cadence — this needs a narrower request rather than more continuing.` });
		} catch (e) {
			if (e instanceof StoppedDuringRecovery) {
				this.history.push({ role: 'model', parts: [{ text: '(Stopped by the user while the model was temporarily unavailable.)' }] });
				host.emit({ type: 'final', text: 'Stopped.', askedUser: false, burn: false });
				return;
			}
			console.error(`[Auditor] (${this.agentId}) run failed`, e);
			host.emit({ type: 'error', message: errorMessage(e) });
		} finally {
			this.dropDanglingToolCall();
			this.running = false;
		}
	}

	private openPlanSteps() {
		return this.plan?.steps.filter((s) => s.status === 'pending' || s.status === 'in_progress') ?? [];
	}

	/** Adds any messages the user typed while the agent was working, merged into the trailing user turn when there is one. */
	private drainSteering(): void {
		if (this.steering.length === 0) return;
		const parts: Part[] = this.steering.splice(0).map((t) => ({ text: `[The user added while you were working]: ${t}` }));
		const last = this.history[this.history.length - 1];
		if (last?.role === 'user') last.parts = [...(last.parts ?? []), ...parts];
		else this.history.push({ role: 'user', parts });
	}

	/** If a run died between the model requesting tools and their results being recorded, remove that request — an unanswered function call makes every later request invalid. */
	private dropDanglingToolCall(): void {
		const last = this.history[this.history.length - 1];
		if (last?.role === 'model' && last.parts?.some((p) => p.functionCall)) this.history.pop();
	}

	/**
	 * Context compaction (FR-6.4). Runs the sequence the FR specifies, as far as it applies to this
	 * history's actual shape:
	 *  1. Duplicate tool results (byte-identical JSON) are elided after their first occurrence.
	 *  2/3. Oversized tool results are shrunk to a stub referencing the tool to re-call — this is
	 *     also how "replace full documents with references" and "drop stale diagnostics" apply here,
	 *     since a tool result already IS the retrieved reference/diagnostic, not a raw document.
	 * Preserved unconditionally, regardless of size: the most recent `PRESERVE_RECENT_ENTRIES`
	 * history entries (current execution state), and the LAST occurrence of any `CRITICAL_TOOL_NAMES`
	 * result (accepted/rejected decisions, QA findings, unresolved issues, source references) —
	 * never both the first-seen-wins dedup nor the size-based elision touch those.
	 */
	private compactForContext(soft = false): { before: number; after: number; duplicatesRemoved: number; elided: number } {
		const before = estimateTokens(this.history);
		const total = this.history.length;
		const preserveRecent = soft ? SOFT_PRESERVE_RECENT_ENTRIES : PRESERVE_RECENT_ENTRIES;
		const thresholdChars = soft ? SOFT_COMPACT_THRESHOLD_CHARS : COMPACT_THRESHOLD_CHARS;

		// Find the LAST index of each critical tool's functionResponse, so only that occurrence is protected.
		const lastCriticalIndex = new Map<string, number>();
		this.history.forEach((content, i) => {
			for (const part of content.parts ?? []) {
				if (part.functionResponse?.name && CRITICAL_TOOL_NAMES.has(part.functionResponse.name)) {
					lastCriticalIndex.set(`${i}:${part.functionResponse.id ?? ''}:${part.functionResponse.name}`, i);
				}
			}
		});
		const protectedIndices = new Set(lastCriticalIndex.values());

		let duplicatesRemoved = 0;
		let elided = 0;
		const seenResponseJson = new Set<string>();
		this.history.forEach((content, i) => {
			if (i >= total - preserveRecent || protectedIndices.has(i)) return;
			for (const part of content.parts ?? []) {
				const fr = part.functionResponse;
				if (!fr) continue;
				const json = JSON.stringify(fr.response ?? {});
				if (json.includes('elided —')) continue; // already a stub — don't re-count it as a "duplicate" on every pass
				if (seenResponseJson.has(json)) {
					fr.response = { output: '[Duplicate of an earlier identical result, elided — call the tool again if you need it restated.]' };
					duplicatesRemoved++;
					continue;
				}
				seenResponseJson.add(json);
				if (json.length > thresholdChars) {
					fr.response = { output: '[Large result from an earlier turn elided — call the tool again if you need it.]' };
					elided++;
				}
			}
		});

		const after = estimateTokens(this.history);
		return { before, after, duplicatesRemoved, elided };
	}
}
