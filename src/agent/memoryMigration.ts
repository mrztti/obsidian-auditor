import type { AgentMemoryItem } from '../settings';

/**
 * One-time cleanup of memory written by earlier versions:
 *  - `topicDocumentMap` (full document text the retired swarm readers stored) is dropped;
 *  - plain "user accepted." decisions carry no information and only crowd semantic search — dropped;
 *  - a rejection reason or approval note becomes `controlFeedback` on its control, so it is injected
 *    automatically the next time that control is drafted;
 *  - only the newest `acceptedConclusion` per control and stage is kept.
 */
export function migrateAgentMemory(items: AgentMemoryItem[]): AgentMemoryItem[] {
	const out: AgentMemoryItem[] = [];
	const latestConclusion = new Map<string, AgentMemoryItem>();
	for (const m of items) {
		if (m.category === 'topicDocumentMap') continue;
		if (m.category === 'acceptedDecision') {
			const match = /^(.+?) \((Stage 1|Stage 2|general fields)\): user (accepted|rejected)\.\s*(?:Note: |Reason: )?(.*)$/s.exec(m.content);
			if (!match) { out.push(m); continue; }
			const [, number, stageLabel, verdict, comment] = match;
			const text = (comment ?? '').trim();
			if (!text || /^\((no comment|none given)\)$/i.test(text)) continue;
			out.push({
				...m,
				category: 'controlFeedback',
				controlNumber: number,
				stage: stageLabel === 'Stage 1' ? 'stage1' : stageLabel === 'Stage 2' ? 'stage2' : 'both',
				source: verdict === 'rejected' ? 'rejection' : 'approval-note',
				content: `${m.createdAt.slice(0, 10)} — ${verdict === 'rejected' ? 'rejected' : 'note on approval'}: ${text}`,
			});
			continue;
		}
		if (m.category === 'acceptedConclusion' && !m.supersededBy) {
			const key = `${m.provenance}|${m.content.includes('Stage 2') ? 2 : 1}`;
			const prev = latestConclusion.get(key);
			if (!prev || prev.createdAt < m.createdAt) latestConclusion.set(key, m);
			continue;
		}
		out.push(m);
	}
	return [...out, ...latestConclusion.values()];
}
