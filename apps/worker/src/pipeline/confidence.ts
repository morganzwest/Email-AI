/**
 * Manifest section 8.5. Deterministic. No other file computes confidence.
 */

export interface ConfidenceInput {
  readonly llmConfidence: number;
  readonly vectorTopFolderId: string | null;
  readonly vectorTopScore: number;
  readonly chosenFolderId: string;
  /** null when the sender has fewer than 5 messages on record. */
  readonly senderPurityForChosen: number | null;
  readonly senderNForChosen: number;
}

export interface ConfidenceResult {
  readonly confidence: number;
  readonly agreement: boolean;
}

const SENDER_MIN_N = 5;
const SENDER_PURITY_HIGH = 0.8;
const SENDER_PURITY_LOW = 0.2;
const VECTOR_UNFAMILIAR = 0.45;
const CONFIDENCE_CEILING = 0.99;

export function finalFolderConfidence(i: ConfidenceInput): ConfidenceResult {
  const agreement = i.vectorTopFolderId === i.chosenFolderId;
  let c = agreement
    ? Math.min(CONFIDENCE_CEILING, i.llmConfidence + 0.07)
    : i.llmConfidence * 0.85;

  if (i.senderPurityForChosen !== null && i.senderNForChosen >= SENDER_MIN_N) {
    if (i.senderPurityForChosen >= SENDER_PURITY_HIGH) c = Math.min(CONFIDENCE_CEILING, c + 0.05);
    if (i.senderPurityForChosen <= SENDER_PURITY_LOW) c = c - 0.1;
  }
  // Nothing in the mailbox looks like this message.
  if (i.vectorTopScore < VECTOR_UNFAMILIAR) c = c - 0.05;

  return {
    confidence: Number(Math.max(0, Math.min(CONFIDENCE_CEILING, c)).toFixed(3)),
    agreement,
  };
}

/**
 * Stage 2 shortcut confidence (manifest 8.4). Lives here because it is a
 * confidence number and confidence numbers are computed in exactly one file.
 */
export function vectorShortcutConfidence(topScore: number): number {
  return Number(Math.min(0.93, 0.75 + topScore * 0.2).toFixed(3));
}
