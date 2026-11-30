import type AuditorPlugin from '../main';
import type { DraftStore } from './draftStore';
import { buildSystemPrompt } from './prompt';
import { RoleAgent } from './roleAgent';
import { AGENT_TOOLS } from './tools';
import type { DraftingService } from './tools/types';
import type { AgentHost } from './types';

/**
 * The interactive chat's agent — a `RoleAgent` with the chat tool set and prompt. It shares its chat
 * session's draft store and drafting runner, so conclusions it asks for (`draft_controls`) are
 * written by isolated per-control workers, and drafts survive across follow-up messages.
 */
export class ChatAgent {
	private inner: RoleAgent;

	constructor(plugin: AuditorPlugin, agentId: string, drafts: DraftStore, drafting: DraftingService) {
		this.inner = new RoleAgent(plugin, {
			agentId,
			tools: AGENT_TOOLS,
			systemPrompt: buildSystemPrompt(),
			memory: plugin.agentMemory,
			drafts,
			drafting,
		});
	}

	get isRunning(): boolean {
		return this.inner.isRunning;
	}

	getSummary(): string {
		return this.inner.getSummary();
	}

	reset(): void {
		this.inner.reset();
	}

	stop(): void {
		this.inner.stop();
	}

	steer(text: string): void {
		this.inner.steer(text);
	}

	/** Records a drafting-queue run in the conversation, so a follow-up message can refer to it. */
	appendExchange(userText: string, modelText: string): void {
		this.inner.appendExchange(userText, modelText);
	}

	async run(userText: string, host: AgentHost, isBurnModeEnabled: () => boolean = () => false): Promise<void> {
		await this.inner.run(userText, host, isBurnModeEnabled);
	}
}
