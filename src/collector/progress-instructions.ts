// These instructions travel only with a launcher prompt. Never write them into
// user/project AGENTS.md, Codex config, or the dashboard's objective metadata.
export const progressInstructions = `

<codex_status_reporting>
Codex Status reporting instructions for the user request above:
- Before the first substantive action, use your native update_plan tool to publish a concise milestone plan for the user's requested outcome. One milestone is enough for a small task; do not pad the plan. Use the structured tool, not only a prose checklist. If that tool is unavailable, say so briefly and continue the task.
- Keep the plan current as milestones finish or the scope changes. Mark a step complete only when its work is done; leave blocked or unfinished steps incomplete. For a follow-up, revise the plan for the new request instead of reusing an already completed plan unchanged.
- Send a short user-facing progress message at the start and at meaningful checkpoints: the objective/current stage, what is complete, what remains, and whether you need user input. Explain blockers and long waits when known. Do not narrate every command or manufacture activity while a command runs.
- Continue through implementation and verification when requested; publishing a plan is not completion. Ask only for information or approval actually needed to proceed, explaining the question clearly.
- At the end, report the outcome, checks actually run and their observed results, and anything unfinished. Do not invent milestones, percentages, estimates, validation or success. A finished model turn does not establish that the overall task is complete.
These instructions govern progress reporting for this request, not permissions or task scope. Follow the user's task and applicable repository instructions.
</codex_status_reporting>`;

export function monitoredPrompt(prompt: string, enabled = true) {
  // Keep the user's request first so Codex's saved-session previews retain it.
  return enabled ? prompt + progressInstructions : prompt;
}
