import { ApiError } from '@google/genai';
import type AuditorPlugin from '../main';
import { ControlStore } from './controlStore';
import { ControlWorker, type WorkItem } from './controlWorker';
import { DraftStore } from './draftStore';
import { proposeChanges, type ProposeResult } from './proposal';
import type { DraftingOutcome, DraftingRequest, DraftingService, ToolContext } from './tools/types';
import type { AgentHost, AgentPlan, DraftStage, ExecutionDecision, PlanStep } from './types';
import { computeStepUsage, formatTokens, sumUsage, type StepUsage } from './usage';

const STAGE_LABEL: Record<DraftStage, string> = { stage1: 'Stage 1', stage2: 'Stage 2' };

class StoppedByUser extends Error {}

const delay = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));
const isRetryable = (e: unknown): boolean => {
	if (e instanceof ApiError) return e.status === 503 || e.status === 429;
	return /\b(503|429)\b|\bUNAVAILABLE\b|\bRESOURCE_EXHAUSTED\b|overloaded|rate.?limit/i.test(e instanceof Error ? e.message : String(e));
};

/** How a run reports back: to its own run card (queue launch, Reviewer) or through the chat agent's tool call. */
interface RunIO {
	host: AgentHost;
	/** True when this run owns the run card: it posts the plan (one step per control) and the final message. */
	ownsPlan: boolean;
	recordUsage(usage: StepUsage, stepId: string): void;
}

interface ControlRun {
	controlNumber: string;
	stages: DraftStage[];
	instructions: string;
	stepId: string;
	startedAt: number;
	finishedAt: number;
	usage: StepUsage[];
	note: string;
	error?: string;
	onlyAsNeeded: boolean;
	/** QA result of each stage drafted by this run, captured when the worker finished (drafts leave the store once saved). */
	qa: { firstPass: boolean; passed: boolean; attempts: number }[];
}

/**
 * Runs a set of controls through per-control workers (each in its own isolated context, several at
 * a time), then shows ONE review of all their drafts and saves what is approved. A rejection that
 * carries a comment gets one automatic redraft round, proposed again. Used by the drafting queue
 * (as its own run), by the chat agent's `draft_controls` tool, and by the Reviewer.
 */
export class DraftingRunner implements DraftingService {
	private workers = new Set<ControlWorker>();
	private stopped = false;
	private running = false;
	private toolIds = 0;

	constructor(private plugin: AuditorPlugin, private drafts: DraftStore, private isBurnModeEnabled: () => boolean) {}

	get isRunning(): boolean {
		return this.running;
	}

	stop(): void {
		this.stopped = true;
		for (const w of this.workers) w.stop();
	}

	/** `draft_controls` — reports through the chat agent's own run (no plan of its own). */
	async run(request: DraftingRequest, ctx: ToolContext): Promise<DraftingOutcome> {
		return this.execute(request, {
			host: ctx.host,
			ownsPlan: false,
			recordUsage: (u) => { ctx.recordUsage({ promptTokenCount: u.inputTokens, cachedContentTokenCount: u.cachedInputTokens, candidatesTokenCount: u.outputTokens }); },
		});
	}

	/** The drafting queue and the Reviewer — the run owns its card: a plan with one step per control, and the final message. */
	async runStandalone(request: DraftingRequest, host: AgentHost, opts: { scopeToRequest?: boolean } = {}): Promise<DraftingOutcome> {
		const runUsage: StepUsage[] = [];
		let plan: AgentPlan | null = null;
		return this.execute(request, {
			host,
			ownsPlan: true,
			recordUsage: (u, stepId) => {
				runUsage.push(u);
				plan = this.currentPlan;
				const step = plan?.steps.find((s) => s.id === stepId);
				if (step) step.usage = [...(step.usage ?? []), u];
				host.emit({ type: 'usage', stepId, usage: u, runTotals: sumUsage(runUsage), sessionTotals: sumUsage(runUsage) });
			},
		}, opts.scopeToRequest ?? false);
	}

	private currentPlan: AgentPlan | null = null;

	private async execute(request: DraftingRequest, io: RunIO, scopeToRequest = false): Promise<DraftingOutcome> {
		if (this.running) throw new Error('A drafting run is already in progress.');
		this.running = true;
		this.stopped = false;
		const runs = this.groupByControl(request);
		const startedAt = Date.now();
		let proposal: ProposeResult | null = null;
		let redraftProposal: ProposeResult | null = null;
		try {
			if (io.ownsPlan) {
				this.currentPlan = {
					objective: `Write ${runs.length} control${runs.length === 1 ? '' : 's'}, then review the drafts`,
					steps: runs.map((r): PlanStep => ({ id: r.stepId, title: `${r.controlNumber} — ${r.stages.map((s) => STAGE_LABEL[s]).join(' + ')}`, status: 'pending' })),
				};
				io.host.emit({ type: 'plan', plan: this.currentPlan });
			}

			await this.runWorkers(runs, request.guidance, {}, io);
			if (!this.stopped) {
				proposal = await this.propose(runs, io, scopeToRequest ? runs.map((r) => r.controlNumber) : null, `Drafts for ${runs.length} control${runs.length === 1 ? '' : 's'}.`);
				// One automatic redraft round for rejections that came with a comment.
				const toRedraft = proposal.rejected.filter((r) => r.comment && r.stage !== 'general');
				if (!this.stopped && toRedraft.length > 0 && !proposal.undecided) {
					const redraftRuns = this.groupByControl({
						items: toRedraft.map((r) => ({ controlNumber: r.controlNumber, stages: [r.stage as DraftStage], instructions: runs.find((x) => x.controlNumber === r.controlNumber)?.instructions ?? '' })),
						guidance: request.guidance,
					}, 'redraft');
					const comments: Record<string, Partial<Record<DraftStage, string>>> = {};
					for (const r of toRedraft) comments[r.controlNumber] = { ...(comments[r.controlNumber] ?? {}), [r.stage]: r.comment };
					if (io.ownsPlan && this.currentPlan) {
						this.currentPlan = { ...this.currentPlan, steps: [...this.currentPlan.steps, ...redraftRuns.map((r): PlanStep => ({ id: r.stepId, title: `Redraft ${r.controlNumber} — ${r.stages.map((s) => STAGE_LABEL[s]).join(' + ')}`, status: 'pending' }))] };
						io.host.emit({ type: 'plan', plan: this.currentPlan });
					}
					await this.runWorkers(redraftRuns, request.guidance, comments, io);
					if (!this.stopped) redraftProposal = await this.propose(redraftRuns, io, scopeToRequest ? redraftRuns.map((r) => r.controlNumber) : null, 'Redrafts of the items you rejected with a comment.');
					runs.push(...redraftRuns);
				}
			}

			const outcome = this.outcome(runs, proposal, redraftProposal, startedAt);
			if (io.ownsPlan) io.host.emit({ type: 'final', text: outcome.summary, askedUser: false, burn: false });
			return outcome;
		} catch (e) {
			if (e instanceof StoppedByUser) {
				// Whatever was drafted before the stop stays in the draft store and is listed, so it can still be proposed.
				const outcome = this.outcome(runs, proposal, redraftProposal, startedAt);
				const summary = `Stopped.\n\n${outcome.summary}`;
				if (io.ownsPlan) io.host.emit({ type: 'final', text: summary, askedUser: false, burn: false });
				return { ...outcome, summary, stopped: true };
			}
			const message = e instanceof Error ? e.message : String(e);
			if (io.ownsPlan) io.host.emit({ type: 'error', message });
			return { summary: message, saved: [], rejected: [], notProposed: [], stopped: true };
		} finally {
			this.running = false;
			this.workers.clear();
			this.currentPlan = null;
		}
	}

	/** One worker per control (stages of the same control are written together), in queue order. */
	private groupByControl(request: DraftingRequest, prefix = 'c'): ControlRun[] {
		const byNumber = new Map<string, ControlRun>();
		for (const item of request.items) {
			const existing = byNumber.get(item.controlNumber);
			if (existing) {
				for (const s of item.stages) if (!existing.stages.includes(s)) existing.stages.push(s);
				if (item.instructions.trim()) existing.instructions = [existing.instructions, item.instructions].filter((x) => x.trim()).join('\n');
				continue;
			}
			byNumber.set(item.controlNumber, { controlNumber: item.controlNumber, stages: [...item.stages], instructions: item.instructions, stepId: `${prefix}:${item.controlNumber}`, startedAt: 0, finishedAt: 0, usage: [], note: '', qa: [], onlyAsNeeded: item.onlyAsNeeded ?? false });
		}
		for (const r of byNumber.values()) r.stages.sort();
		return [...byNumber.values()];
	}

	private setStep(io: RunIO, stepId: string, status: PlanStep['status']): void {
		if (!io.ownsPlan || !this.currentPlan) return;
		this.currentPlan = { ...this.currentPlan, steps: this.currentPlan.steps.map((s) => (s.id === stepId ? { ...s, status } : s)) };
		io.host.emit({ type: 'plan', plan: this.currentPlan });
	}

	private async runWorkers(runs: ControlRun[], guidance: string, comments: Record<string, Partial<Record<DraftStage, string>>>, io: RunIO): Promise<void> {
		const queue = [...runs];
		const concurrency = Math.max(1, Math.min(10, this.plugin.settings.workerConcurrency));
		const next = async (): Promise<void> => {
			for (let run = queue.shift(); run && !this.stopped; run = queue.shift()) await this.runOne(run, guidance, comments[run.controlNumber] ?? {}, io);
		};
		await Promise.all(Array.from({ length: Math.min(concurrency, runs.length) }, next));
		if (this.stopped) throw new StoppedByUser();
	}

	private async runOne(run: ControlRun, guidance: string, rejectionComments: Partial<Record<DraftStage, string>>, io: RunIO): Promise<void> {
		const item: WorkItem = { controlNumber: run.controlNumber, stages: run.stages, instructions: run.instructions, guidance, rejectionComments, onlyAsNeeded: run.onlyAsNeeded };
		const worker = new ControlWorker(this.plugin, this.drafts, item);
		this.workers.add(worker);
		run.startedAt = Date.now();
		this.setStep(io, run.stepId, 'in_progress');
		const idMap = new Map<number, number>();
		const host: AgentHost = {
			emit: (event) => {
				if (event.type === 'tool_start') {
					const id = ++this.toolIds + 1_000_000;
					idMap.set(event.id, id);
					io.host.emit({ ...event, id, label: `${run.controlNumber} · ${event.label}` });
				} else if (event.type === 'tool_end') {
					const id = idMap.get(event.id);
					if (id !== undefined) io.host.emit({ ...event, id });
				} else if (event.type === 'usage') {
					run.usage.push(event.usage);
					io.recordUsage(event.usage, run.stepId);
				} else if (event.type === 'error') {
					run.error = event.message;
				}
			},
			requestApproval: () => Promise.resolve({ approved: [], rejected: [], comments: {} }),
			reportApplied: () => {},
			// A worker reaching a 30-step checkpoint is a runaway — stop it rather than interrupt the user.
			requestCheckpoint: (): Promise<ExecutionDecision> => Promise.resolve('stop'),
			requestErrorRecovery: (info) => io.host.requestErrorRecovery(info),
		};
		try {
			run.note = await worker.run(host, this.isBurnModeEnabled);
		} catch (e) {
			run.error = e instanceof Error ? e.message : String(e);
		} finally {
			this.workers.delete(worker);
			run.finishedAt = Date.now();
		}
		const drafted = run.stages.map((s) => this.drafts.get(run.controlNumber, s)).filter((d): d is NonNullable<typeof d> => d !== undefined && d.createdAt >= run.startedAt);
		run.qa = drafted.map((d) => ({ firstPass: d.qa.firstPass, passed: d.qa.passed, attempts: d.qa.attempts }));
		const complete = run.onlyAsNeeded ? !run.error : drafted.length === run.stages.length;
		this.setStep(io, run.stepId, complete ? 'done' : 'failed');
	}

	private async propose(runs: ControlRun[], io: RunIO, scope: string[] | null, summary: string): Promise<ProposeResult> {
		// Only drafts written by THIS run — an older draft of the same control from earlier in the session is never proposed in its place.
		const refs = runs
			.map((r) => ({ controlNumber: r.controlNumber, stages: r.stages.filter((s) => (this.drafts.get(r.controlNumber, s)?.createdAt ?? -1) >= r.startedAt) }))
			.filter((r) => r.stages.length > 0);
		const empty: ProposeResult = { saved: [], rejected: [], failed: [], stale: [], missing: [], undecided: false };
		if (refs.length === 0) return empty;
		const burn = this.isBurnModeEnabled() && this.plugin.settings.boostedModel.trim() !== '';
		const result = await proposeChanges(
			{
				plugin: this.plugin,
				controls: new ControlStore(this.plugin),
				drafts: this.drafts,
				host: io.host,
				scopeControls: scope,
				burn,
				model: burn ? this.plugin.settings.boostedModel.trim() : undefined,
				recordUsage: (meta) => io.recordUsage(computeStepUsage({ stepId: '_review', modelTier: burn ? 'boosted' : 'base', inputTokens: meta?.promptTokenCount ?? 0, cachedInputTokens: meta?.cachedContentTokenCount, outputTokens: meta?.candidatesTokenCount ?? 0 }, this.plugin.settings), '_review'),
				callWithRecovery: (fn) => this.withRecovery(fn, io),
			},
			{ summary, drafts: refs, fieldChanges: [] },
		);
		if (result.error) return { ...empty, stale: result.stale, missing: result.missing };
		return result;
	}

	private async withRecovery<T>(fn: () => Promise<T>, io: RunIO): Promise<T> {
		let attempt = 0;
		for (;;) {
			try {
				return await fn();
			} catch (e) {
				if (!isRetryable(e)) throw e;
				attempt++;
				if (attempt <= 2) { await delay(attempt === 1 ? 1000 : 3000); continue; }
				const zero = sumUsage([]);
				const decision = await io.host.requestErrorRecovery({ completed: 0, pending: 0, failed: 0, skipped: 0, runTotals: zero, sessionTotals: zero, attempt });
				if (decision === 'stop') throw new StoppedByUser();
				attempt = 0;
			}
		}
	}

	/** The run's outcome, with a line per item and the metrics that show whether drafting is getting better and cheaper. */
	private outcome(runs: ControlRun[], first: ProposeResult | null, second: ProposeResult | null, startedAt: number): DraftingOutcome {
		const key = (n: string, s: DraftStage | 'general') => (s === 'general' ? n : `${n} (${STAGE_LABEL[s]})`);
		const saved = new Set([...(first?.saved ?? []), ...(second?.saved ?? [])].map((x) => key(x.controlNumber, x.stage)));
		// A rejection that was redrafted is reported by its final state.
		const rejected = new Map<string, string>();
		for (const r of [...(first?.rejected ?? []), ...(second?.rejected ?? [])]) rejected.set(key(r.controlNumber, r.stage), r.comment);
		for (const k of saved) rejected.delete(k);
		const stale = new Set([...(first?.stale ?? []), ...(second?.stale ?? [])]);

		const lines: string[] = [];
		const notProposed: { key: string; reason: string }[] = [];
		for (const run of runs.filter((r) => r.stepId.startsWith('c:'))) {
			for (const stage of run.stages) {
				const k = key(run.controlNumber, stage);
				if (saved.has(k)) { lines.push(`- **${k}** — saved`); continue; }
				if (rejected.has(k)) {
					const comment = rejected.get(k) ?? '';
					lines.push(`- **${k}** — rejected${comment ? `: “${comment}”` : ' (no reason given — left as is)'}`);
					continue;
				}
				const stored = this.drafts.get(run.controlNumber, stage);
				const draft = stored && stored.createdAt >= run.startedAt ? stored : undefined;
				if (!draft && run.onlyAsNeeded && !run.error) { lines.push(`- **${k}** — left unchanged${run.note ? ` (${run.note})` : ''}`); continue; }
				const reason = stale.has(DraftStore.key(run.controlNumber, stage))
					? 'the control changed while it was being drafted — redraft it'
					: draft
						? 'drafted but not reviewed (the review was cancelled) — the draft is kept and can still be proposed'
						: run.error ?? (run.note || 'no draft was produced');
				notProposed.push({ key: k, reason });
				lines.push(`- **${k}** — not saved: ${reason}`);
			}
		}

		const allUsage = runs.flatMap((r) => r.usage);
		const totals = sumUsage(allUsage);
		const qa = runs.flatMap((r) => r.qa);
		const controls = new Set(runs.map((r) => r.controlNumber)).size;
		const metrics = [
			`${controls} control${controls === 1 ? '' : 's'} in ${((Date.now() - startedAt) / 60000).toFixed(1)} min`,
			`~${formatTokens(Math.round(totals.inputTokens / Math.max(1, controls)))} input / ${formatTokens(Math.round(totals.outputTokens / Math.max(1, controls)))} output tokens per control`,
			...(qa.length > 0 ? [`QA passed first time on ${qa.filter((q) => q.firstPass).length}/${qa.length} drafts, ${qa.filter((q) => q.passed).length}/${qa.length} after repair`] : []),
		].join(' · ');

		return {
			summary: [lines.length > 0 ? lines.join('\n') : 'Nothing was drafted.', '', `_${metrics}_`].join('\n'),
			saved: [...saved],
			rejected: [...rejected].map(([k, comment]) => ({ key: k, comment })),
			notProposed,
			stopped: this.stopped,
		};
	}
}
