import * as z from 'zod/v4';

/**
 * The agent's final output. Lives here, not in core, because it is not a
 * tool's input/output contract — no operation produces or consumes it, and
 * core's operations/<tool>/ pattern (schema + operation + GitHub call) does
 * not fit something with no GitHub call behind it. Not in a provider file
 * either, since it must survive a provider swap unchanged. This is the
 * orchestrator's own domain type: what the loop produces and validates.
 *
 * Deliberately excludes execution metadata (hitCap, iteration count, trace)
 * — this schema validates untrusted model output, and mixing in our own
 * bookkeeping would weaken that validation. See `RunResult` for that.
 */
export const reviewSchema = z.object({
  summary: z.string().describe('2-3 sentences on what the PR does.'),
  findings: z.array(
    z.object({
      file: z.string(),
      line: z.number().int().positive().optional(),
      severity: z.enum(['info', 'minor', 'major']),
      comment: z.string(),
    }),
  ),
  risks: z.array(z.string()).describe('Unsafe, breaking, or untested changes.'),
  suggestions: z.array(z.string()).describe('Concrete, optional improvements.'),
});

export type Review = z.infer<typeof reviewSchema>;

/** A single event in a run's trace, for Stage 4's stderr output and future persistence. */
export type TraceEvent =
  | { type: 'model_call'; iteration: number; stopReason: string; usage?: { inputTokens?: number; outputTokens?: number } }
  | { type: 'tool_call'; iteration: number; name: string; input: unknown }
  | { type: 'tool_result'; iteration: number; name: string; isError: boolean }
  | { type: 'tool_call_rejected'; iteration: number; name: string; reason: string }
  | { type: 'context_budget_trimmed'; iteration: number; droppedMessages: number }
  | { type: 'output_repair_attempted'; iteration: number; parseError: string }
  | { type: 'iteration_cap_hit'; iteration: number };

export interface RunResult {
  review: Review;
  /** True when the run stopped due to the iteration cap rather than a natural finish. */
  hitCap: boolean;
  iterations: number;
  trace: TraceEvent[];
}
