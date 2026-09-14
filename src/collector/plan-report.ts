import { z } from 'zod';

const reportSchema = z
  .object({
    milestones: z
      .array(
        z
          .object({
            text: z.string().trim().min(1).max(500),
            completed: z.boolean(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();

export function planReportInstructions(runId: string) {
  z.string().uuid().parse(runId);
  return `
If native update_plan is unavailable, report the plan in an assistant progress message using this exact envelope (no code fences):
<codex_status_plan run="${runId}">
{"milestones":[{"text":"Replace with an actual task milestone","completed":false}]}
</codex_status_plan>
Use your own task-specific milestones, not the example text. Publish the initial list before any substantive work and the full updated list as milestones finish or change. Keep ordinary progress prose outside the envelope. Use this run ID for every report in this request; previous run IDs are obsolete. Emit it as an assistant message, not through a command, file, or tool output. An unavailable planning tool is a reason to use this fallback, not to omit the plan.
`;
}

// This is an explicit model report, not inference from prose or command output.
// The per-run ID prevents quoted reports from a previous turn being reused.
export function parsePlanReport(text: string, runId: string) {
  const opening = `<codex_status_plan run="${runId}">`,
    closing = '</codex_status_plan>';
  const start = text.indexOf(opening);
  if (start < 0) return null;
  const before = text.slice(0, start);
  if (before.slice(before.lastIndexOf('\n') + 1).trim()) return null;
  if ((before.match(/^\s*```/gm)?.length ?? 0) % 2) return null;
  const end = text.indexOf(closing, start + opening.length);
  if (end < 0 || text.indexOf(opening, start + opening.length) >= 0)
    return { invalid: true } as const;
  const after = text.slice(end + closing.length);
  if (after.split('\n')[0].trim()) return { invalid: true } as const;
  const body = text.slice(start + opening.length, end);
  if (Buffer.byteLength(body) > 32768) return { invalid: true } as const;
  try {
    const report = reportSchema.parse(JSON.parse(body));
    return {
      invalid: false,
      milestones: report.milestones,
      remainingText: (before + after).trim(),
    } as const;
  } catch {
    return { invalid: true } as const;
  }
}
