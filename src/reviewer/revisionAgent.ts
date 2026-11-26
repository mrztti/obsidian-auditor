import type AuditorPlugin from '../main';
import { RoleAgent } from '../swarm/roleAgent';
import { buildSystemPrompt } from '../agent/prompt';
import { AGENT_TOOLS } from '../agent/tools';
import type { AgentHost } from '../agent/types';

/**
 * Appended to the regular agent's system prompt (not a replacement for it): the reviewer's agent
 * is the same agent, with the same tools, research steps, writing conventions, QA gate and
 * Burn Mode — it just takes its instructions from a human reviewer's notes and works on ONE control
 * per task.
 */
const REVIEW_ADDENDUM = `

## REVIEWER MODE — you are applying a human reviewer's notes to ONE control
A human reviewer left notes on the control named in the request. The notes are authoritative instructions for what must change — but you do the work exactly as you would for any drafting task, with the same standards of evidence and quality:
- You work on this ONE control only. propose_control_changes refuses any other control. Other controls are handled in separate tasks.
- Follow the full workflow: update_plan; get_controls (read the record and auditGuidance); gather CURRENT evidence the way the normal steps describe (recall_memory, search_documents / read_document) for everything the notes touch; then for every Stage 1 / Stage 2 conclusion or rating the notes require you to change: WRITE it with prepare_control_conclusion (pass the existing text as priorConclusion and the reviewer's notes, verbatim and split into separate items, as requestedChanges), QA it with qa_review_conclusions_batch, use the QA-corrected text/rating, and only then propose_control_changes. This write → QA → propose order is enforced: a conclusion or rating that was not drafted with prepare_control_conclusion, or has not passed QA, will be refused.
- Change only what the notes ask for. Do not touch a stage the notes do not concern, and do not re-rate or reword anything they do not mention. A rating changes only if the notes (or the evidence the notes asked you to apply) require it.
- If a note needs information you cannot find in the vault, say so plainly in the conclusion/unresolved issues rather than inventing it, and use ask_user only if the note is ambiguous in a way that matters.
- Never add or edit control comments, and never touch the review notes themselves.
- Mark the drafting and QA plan steps burn: true, as usual.
- Call propose_control_changes once, for this control, then finish with a one-line summary of what changed or why nothing did.`;

/**
 * The Reviewer's agent: the regular chat agent (full tool registry, standard system prompt, shared
 * memory, Burn Mode) restricted to one control per task. The Apply tab runs it control by control;
 * `startTask` scopes it to that control, so the write → QA → propose cycle happens one control at a time.
 */
export class RevisionAgent {
	private inner: RoleAgent;

	constructor(plugin: AuditorPlugin, agentId: string) {
		this.inner = new RoleAgent(plugin, {
			agentId,
			tools: AGENT_TOOLS,
			systemPrompt: buildSystemPrompt() + REVIEW_ADDENDUM,
			memory: plugin.agentMemory,
		});
	}

	get isRunning(): boolean {
		return this.inner.isRunning;
	}

	stop(): void {
		this.inner.stop();
	}

	/** Runs the agent on exactly one control, with a fresh conversation. */
	async runControl(controlNumber: string, userText: string, host: AgentHost, isBurnModeEnabled: () => boolean): Promise<void> {
		this.inner.startNewTask();
		this.inner.setScope([controlNumber]);
		try {
			await this.inner.run(userText, host, isBurnModeEnabled);
		} finally {
			this.inner.setScope(null);
		}
	}
}
