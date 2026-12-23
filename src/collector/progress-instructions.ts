import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { planReportInstructions } from './plan-report.js';

// These instructions travel only with a launcher prompt. Never write them into
// user/project AGENTS.md, Codex config, or the dashboard's objective metadata.
export const progressInstructions = `

<codex_status_reporting>
Codex Status reporting instructions for the user request above:
- Before the first substantive action, publish a concise milestone plan for the user's requested outcome. One milestone is enough for a small task; do not pad the plan. Prefer the native update_plan tool. When it is unavailable, use the structured-message fallback specified below; ordinary prose alone does not supply dashboard milestones.
- Keep the plan current as milestones finish or the scope changes. Mark a step complete only when its work is done; leave blocked or unfinished steps incomplete. For a follow-up, revise the plan for the new request instead of reusing an already completed plan unchanged.
- Send a short user-facing progress message at the start and at meaningful checkpoints: the objective/current stage, what is complete, what remains, and whether you need user input. Explain blockers and long waits when known. Do not narrate every command or manufacture activity while a command runs.
- In every user-facing reply, including the start, progress updates, answers to questions, input requests, and the final report, reassess and include a standalone plain-text "Time remaining: ..." line near the start. Once you have inspected the task, use the remaining steps and observed check durations to give a broad, qualified range when they support one; state material assumptions and revise it as evidence changes. Do not default to "unknown" just because the range is uncertain. If an external wait or unscoped work makes total completion time impossible to bound, say "Time remaining: unknown" with the reason. During active work, then add a standalone "Next checkpoint in: ..." line with an evidence-based range for the next check you control; if even that cannot be timed, say why. An earlier range must not remain current after a blocker invalidates it. Do not infer estimates from elapsed time or milestone counts alone. When the requested work is complete, write "Time remaining: complete". The dashboard reads these lines from your reply.
- When delegating substantial native subagent work, request a standalone "Time remaining: ..." in the worker’s ordinary progress updates.
- Continue through implementation and verification when requested; publishing a plan is not completion. Ask only for information or approval actually needed to proceed, explaining the question clearly.
- At the end, report the outcome, checks actually run and their observed results, and anything unfinished. Do not invent milestones, percentages, estimates, validation or success. A finished model turn does not establish that the overall task is complete.
These instructions govern progress reporting for this request, not permissions or task scope. Follow the user's task and applicable repository instructions.
</codex_status_reporting>`;

function machinePreferences(home: string): string {
  const path = join(home, '.config', 'codex-status', 'launch-guidance.md');
  try {
    const file = statSync(path);
    if (!file.isFile() || file.size > 4096) {
      console.warn('Ignoring launch-guidance.md. Use a regular UTF-8 file of at most 4096 bytes.');
      return '';
    }
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn('Could not read the optional Codex Status launch-guidance.md.');
    return '';
  }
}

export function monitoredPrompt(
  prompt: string,
  enabled = true,
  planRunId?: string,
  home = homedir(),
  standalone = false,
) {
  // Keep the user's request first so Codex's saved-session previews retain it.
  if (!enabled) return prompt;
  const preferences = machinePreferences(home);
  const extra =
    (standalone
      ? '\nFor a required decision, ask one live question and keep this turn open until answered. Prefer blocking input when available. Describe local evidence or an existing control socket by role. Ask for a nonsecret choice or result. Keep private paths and credentials local.\n'
      : '') +
    (preferences
      ? '\nOptional workflow preferences from this machine. Apply when relevant and follow the current request.\n' +
        preferences +
        '\n'
      : '') +
    (planRunId ? planReportInstructions(planRunId) : '');
  return (
    prompt +
    progressInstructions.replace(
      '</codex_status_reporting>',
      () => extra + '</codex_status_reporting>',
    )
  );
}
