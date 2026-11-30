import type { AgentTool } from './types';
import { askUserTool, updatePlanTool } from './plan';
import { findControlsTool, getControlsTool, proposeChangesTool } from './controls';
import { prepareControlConclusionTool } from './conclusion';
import { listDocumentsTool, readDocumentTool, searchDocumentsTool } from './documents';
import { findEvidenceTool } from './findEvidence';
import { searchReferenceStyleTool } from './referenceStyle';
import { recallMemoryTool, rememberFactTool } from './memory';
import { draftControlsTool, finishControlTool } from './workflow';

/**
 * The chat agent: answers questions from the vault, and delegates every conclusion it writes to
 * `draft_controls` (isolated per-control workers) instead of drafting inside its own context.
 */
export const AGENT_TOOLS: AgentTool[] = [
	updatePlanTool,
	recallMemoryTool,
	findControlsTool,
	getControlsTool,
	searchDocumentsTool,
	listDocumentsTool,
	readDocumentTool,
	searchReferenceStyleTool,
	draftControlsTool,
	proposeChangesTool,
	rememberFactTool,
	askUserTool,
];

/** A per-control worker: research one control and write its conclusion(s) — nothing else. */
export const WORKER_TOOLS: AgentTool[] = [
	findEvidenceTool,
	searchDocumentsTool,
	readDocumentTool,
	listDocumentsTool,
	searchReferenceStyleTool,
	recallMemoryTool,
	prepareControlConclusionTool,
	finishControlTool,
];
