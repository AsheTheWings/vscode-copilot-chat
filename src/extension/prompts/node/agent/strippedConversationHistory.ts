/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IBuildPromptContext, IToolCallRound } from '../../../prompt/common/intents';

/**
 * Clarification header injected at the top of every stripped summary so the model
 * understands why tool activity is absent from the compacted history.
 */
export const STRIP_HEADER =
	'> **Note:** This is a tool-stripped conversation summary. ' +
	'All tool calls and their results have been omitted. ' +
	'Only user messages and assistant responses (including full reasoning) are preserved below.\n\n';

/**
 * Marker prepended when oldest entries have been dropped to satisfy the token budget.
 */
export const STRIP_TRUNCATION_NOTICE = '> *(Oldest entries omitted to fit context window.)*\n\n';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface StrippedSummaryParts {
	/** Fixed header explaining the strip mode to the model. */
	readonly header: string;
	/** One rendered Markdown string per logical conversation entry (user turn or
	 *  assistant round). Ordered chronologically, oldest first. The caller owns
	 *  the token-budget loop and may drop entries from the front of this array. */
	readonly parts: string[];
}

/**
 * Collects and renders conversation history keeping **only**:
 * - User messages (`turn.request.message`)
 * - Assistant response text (`round.response`)
 * - Assistant reasoning/thinking blocks (`round.thinking.text`) — full, untruncated
 *
 * Tool calls and tool results are entirely omitted.
 * Stops as soon as an existing {@link IToolCallRound.summary} checkpoint is found
 * (identical boundary rule to all other summarization modes).
 *
 * Returns raw parts so the caller can perform token-aware budget trimming before
 * assembling the final string.
 */
export function buildStrippedSummaryParts(promptContext: IBuildPromptContext): StrippedSummaryParts {
	const entries = collectEntries(promptContext);
	return { header: STRIP_HEADER, parts: renderEntries(entries) };
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

type UserEntry = { kind: 'user'; text: string };
type AssistantEntry = { kind: 'assistant'; thinking?: string | string[]; response: string };
type SummaryCheckpoint = { kind: 'checkpoint'; text: string };

type Entry = UserEntry | AssistantEntry | SummaryCheckpoint;

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

function collectEntries(promptContext: IBuildPromptContext): Entry[] {
	const entries: Entry[] = [];

	// --- current-turn tool call rounds (newest last) ---
	const currentRounds: IToolCallRound[] = [];
	for (let i = (promptContext.toolCallRounds?.length ?? 0) - 1; i >= 0; i--) {
		const round = promptContext.toolCallRounds![i];
		if (round.summary) {
			entries.unshift({ kind: 'checkpoint', text: round.summary });
			return prependCurrentRounds(currentRounds, entries);
		}
		currentRounds.push(round);
	}
	prependCurrentRounds(currentRounds, entries);

	// Include current user query (for non-continuation turns)
	if (promptContext.query && !promptContext.isContinuation) {
		entries.unshift({ kind: 'user', text: promptContext.query });
	}

	// --- history turns (newest first, then reversed) ---
	const historyEntries: Entry[] = [];
	for (const turn of Array.from(promptContext.history).reverse()) {
		const turnEntries: Entry[] = [];
		const roundEntries: Entry[] = [];
		let foundCheckpoint = false;

		for (let i = turn.rounds.length - 1; i >= 0; i--) {
			const round = turn.rounds[i];
			if (round.summary) {
				historyEntries.unshift({ kind: 'checkpoint', text: round.summary });
				foundCheckpoint = true;
				break;
			}
			roundEntries.unshift(roundToEntry(round));
		}

		if (!foundCheckpoint && !turn.isContinuation) {
			turnEntries.push({ kind: 'user', text: turn.request.message });
		}
		turnEntries.push(...roundEntries);
		historyEntries.unshift(...turnEntries);

		if (foundCheckpoint) {
			break;
		}
	}

	entries.unshift(...historyEntries);
	return entries;
}

function prependCurrentRounds(rounds: IToolCallRound[], target: Entry[]): Entry[] {
	// rounds were collected newest-first; reverse to get chronological order
	for (let i = rounds.length - 1; i >= 0; i--) {
		target.unshift(roundToEntry(rounds[i]));
	}
	return target;
}

function roundToEntry(round: IToolCallRound): AssistantEntry {
	let thinking: string | string[] | undefined;
	if (round.thinking) {
		thinking = round.thinking.text;
	}
	return { kind: 'assistant', thinking, response: round.response };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderEntries(entries: Entry[]): string[] {
	return entries.map(entry => {
		switch (entry.kind) {
			case 'user':
				return `**User:** ${entry.text}\n\n`;

			case 'assistant': {
				let text = '';
				if (entry.thinking) {
					const thinkingText = Array.isArray(entry.thinking)
						? entry.thinking.join('')
						: entry.thinking;
					if (thinkingText.trim()) {
						// Indent each line of the thinking block with blockquote marker
						const indented = thinkingText
							.split('\n')
							.map(line => `> ${line}`)
							.join('\n');
						text += `> 💭 *Reasoning:*\n${indented}\n\n`;
					}
				}
				if (entry.response.trim()) {
					text += `**Assistant:** ${entry.response}\n\n`;
				}
				return text;
			}

			case 'checkpoint':
				// Re-use an existing compacted summary as a section boundary
				return `<conversation-summary>\n${entry.text}\n</conversation-summary>\n\n`;
		}
	});
}
