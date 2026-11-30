import type AuditorPlugin from '../main';
import type { ControlRecord } from '../controlNote';
import type { DraftStore } from './draftStore';
import { ControlStore } from './controlStore';
import { buildWorkerPrompt } from './prompt';
import { RoleAgent } from './roleAgent';
import { WORKER_TOOLS } from './tools';
import type { AgentHost, DraftStage } from './types';

const STAGE_TITLE: Record<DraftStage, string> = { stage1: 'Stage 1 (Test of Design)', stage2: 'Stage 2 (Test of Effectiveness)' };

export interface WorkItem {
	controlNumber: string;
	stages: DraftStage[];
	/** The user's instructions for this control (a queue note, reviewer notes). */
	instructions: string;
	/** Instructions for the whole batch. */
	guidance: string;
	/** A reviewer's rejection comment per stage, when this is a redraft. */
	rejectionComments: Partial<Record<DraftStage, string>>;
	/** Write only the stages the instructions actually require changing (the Reviewer's notes); leave the others untouched. */
	onlyAsNeeded: boolean;
}

/** Everything the user said about this control, in one block — the drafting tool passes it to the writer at the highest precedence. */
function userInstructions(item: WorkItem): string {
	return [
		...(item.instructions.trim() ? [`For this control: ${item.instructions.trim()}`] : []),
		...(item.guidance.trim() ? [`For the whole batch: ${item.guidance.trim()}`] : []),
		...(['stage1', 'stage2'] as const).flatMap((s) => (item.rejectionComments[s]?.trim() ? [`The reviewer rejected the previous ${STAGE_TITLE[s]} draft: "${item.rejectionComments[s]?.trim()}" — address this.`] : [])),
	].join('\n');
}

/** The worker's first (and only) user message: the control itself, so it never has to look it up. */
function briefing(record: ControlRecord, item: WorkItem): string {
	const existing = item.stages.flatMap((s) => {
		const text = s === 'stage1' ? record.todConclusion : record.toeConclusion;
		const rating = s === 'stage1' ? record.todRating : record.toeRating;
		return text.trim() ? [`Existing ${STAGE_TITLE[s]} conclusion (rating "${rating || 'unrated'}") — context only, not evidence:`, text.trim(), ''] : [];
	});
	const instructions = userInstructions(item);
	return [
		item.onlyAsNeeded
			? `Apply the user's instructions below to control ${record.number}: rewrite ONLY the stage(s) among ${item.stages.map((s) => STAGE_TITLE[s]).join(' / ')} that the instructions actually require changing, and leave any other stage untouched (do not call prepare_control_conclusion for it). Change only what the instructions ask for. If they ask for something other than a conclusion or rating, say so in finish_control.`
			: `Write ${item.stages.map((s) => STAGE_TITLE[s]).join(' and ')} for control ${record.number}.`,
		'',
		`Standard: ${record.standard || '(not set)'}${record.topic ? ` — Topic: ${record.topic}` : ''}`,
		'Control text:',
		record.control,
		'',
		...(record.auditGuidance.trim() ? ['Audit guidance (house instructions for this control):', record.auditGuidance.trim(), ''] : []),
		...existing,
		...(instructions ? ['The user\'s instructions (highest priority):', instructions, ''] : []),
		'Start with find_evidence.',
	].join('\n');
}

/**
 * Researches and writes ONE control in its own fresh, isolated context, then stops. Its drafts land
 * in the shared draft store; the runner proposes them. Isolation is the point: no other control's
 * evidence or drafts can leak in, and each model turn only re-sends this one control's research.
 */
export class ControlWorker {
	private agent: RoleAgent;

	constructor(private plugin: AuditorPlugin, drafts: DraftStore, private item: WorkItem) {
		this.agent = new RoleAgent(plugin, {
			agentId: `worker-${item.controlNumber}`,
			tools: WORKER_TOOLS,
			systemPrompt: buildWorkerPrompt(plugin, item.stages),
			memory: plugin.agentMemory,
			drafts,
			planless: true,
			itemInstructions: (n) => (n === item.controlNumber ? userInstructions(item) : ''),
		});
		this.agent.setScope([item.controlNumber]);
	}

	stop(): void {
		this.agent.stop();
	}

	/** Runs the worker to completion; resolves with its closing summary (or an explanation when the control can't be found). */
	async run(host: AgentHost, isBurnModeEnabled: () => boolean): Promise<string> {
		const { found } = await new ControlStore(this.plugin).load([this.item.controlNumber]);
		const record = found[0]?.record;
		if (!record) return `Control ${this.item.controlNumber} was not found.`;
		await this.agent.run(briefing(record, this.item), host, isBurnModeEnabled);
		return this.agent.finalText;
	}
}
