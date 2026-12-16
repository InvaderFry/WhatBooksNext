---
name: ship-phase
description: Use when a PLAN.md phase or a meaningful chunk of features is finished and should go out as a pull request for Codex review, fixes, and merge.
---

# Ship a phase

Use REST (`gh api`) for GitHub, never `gh pr`. See "GitHub access in cloud
sessions" in CLAUDE.md.

1. **Check it's ready.** Run the test, lint and typecheck commands from CLAUDE.md.
   Fix failures first.
2. **Update state.** Tick finished items in `PLAN.md`. Add an entry to
   `PROGRESS.md`: what shipped, what's next, open questions.
3. **Open the PR** against `main`, not as a draft. Codex reviews automatically
   when a PR opens. PR description:
   - Phase name and the `PLAN.md` items it covers
   - What changed, in 3-6 bullets
   - How it was tested
   - "Needs manual check on Windows:" list, or "none"
4. **Turn on auto-fix for this PR**, so this session gets CI failures and
   review comments as they arrive.
5. **Round 1.** When the Codex review arrives, follow "Handling review comments"
   in CLAUDE.md. Push all fixes in one push, then request a re-review:
   `gh api repos/{owner}/{repo}/issues/{n}/comments -f body='@codex review'`
   If Codex's first review found nothing, skip to step 7.
6. **Round 2.** Same as round 1, without requesting a third review. If anything
   is still open, summarise it for the owner and stop without merging.
7. **Merge.** Get the head commit's check runs. If all completed successfully
   (Ubuntu and Windows) and no review findings are open, merge:
   `gh api -X PUT repos/{owner}/{repo}/pulls/{n}/merge -f merge_method=squash`
   If CI is still running, wait and check again. If merging fails, report the
   error and stop. The owner will merge by hand.
8. **Hand off.** Final message: merged or not, anything left open, and the next
   phase from `PLAN.md`. Recommend a fresh session for the next phase.
