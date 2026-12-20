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
};
