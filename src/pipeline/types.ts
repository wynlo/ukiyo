import type { ReferenceRequest } from '../references.js';

export type StepName = 'gen' | 'animate' | 'edit' | 'cut' | 'final' | 'sheet' | 'pack' | 'redo' | 'restore' | 'review' | 'import' | 'plan' | 'motion';

export type PipelineEvent =
  | { type: 'start'; step: StepName; target: string; message?: string }
  | { type: 'done'; step: StepName; target: string; message?: string }
  | { type: 'skip'; step: StepName; target: string; message?: string }
  | { type: 'warn'; step: StepName; target: string; message: string }
  | { type: 'error'; step: StepName; target: string; message: string }
  | { type: 'wait'; step: StepName; target: string; ms: number; message: string }
  | { type: 'log'; message: string };

export type Emit = (event: PipelineEvent) => void;

/** One asset `ukiyo plan` looked at. */
export type PlanRow = { target: string; asset: string; score: number; threshold: number; action: string; trigger?: string; pieces?: string[]; dropped?: string[]; plan?: { pieces: unknown[]; existing: unknown[] }; effects?: string };

export type PipelineOptions = {
  /** Per-request reference overrides (`--ref`, `--no-refs`, `--refs-only`, `--max-refs`, `--pending-refs`). */
  refs?: ReferenceRequest;
  /** Skip the post-final gates (`final --no-gates`). */
  noGates?: boolean;
  /** `gen --allow-small`: generate a target whose frames cannot reach its `drawn` size (`ukiyo size`). */
  allowSmall?: boolean;
  /**
   * With `force`: a file written at or after this time (epoch ms) is kept. The queue sets it to the
   * first start of an entry, so a run that continues after a quota limit does not draw its finished images again.
   */
  forceSince?: number;
  /** The number of provider calls at a time, in place of `provider.concurrency`. The queue sets 1. */
  concurrency?: number;
};
