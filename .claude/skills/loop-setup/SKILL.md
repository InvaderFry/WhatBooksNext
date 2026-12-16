---
name: loop-setup
description: Use once per repository to set it up for the Claude-builds / Codex-reviews loop, either a new repo made from the template or an existing repo being brought into the loop.
---

# Set up the agent loop in this repo

Use REST (`gh api`) for GitHub, never `gh pr`.

## 1. Files

- **New repo from the template:** the workflow files are already here. Go to step 2.
- **Existing repo:** copy `.claude/skills/`, `AGENTS.md`, and the "Workflow"
  section of `CLAUDE.md` from the owner's template repository (the owner will
  name it). Merge with the existing CLAUDE.md, don't overwrite it. Create
  `PLAN.md` and `PROGRESS.md` from what's in the repo if they don't exist.

## 2. Fill in the project details

- Fill in the "Project" section of CLAUDE.md: what the app is, stack, and the
  exact install, run, test, lint, typecheck and build commands.
- Add app-specific review rules to AGENTS.md (what data must never be lost,
  risky areas, Windows-specific concerns).

## 3. CI

Make `.github/workflows/ci.yml` match the real stack. Keep the Ubuntu + Windows
matrix. It should run install, typecheck/lint, and tests. Remove steps the stack
doesn't have rather than leaving them failing.

## 4. Repo settings (best effort)

Try these with REST. They need admin rights on the repo, which this session's
GitHub connection may not have. If a call returns 403 or 404, don't retry: list
the setting for the owner to turn on in the browser, and continue.

- Delete branches after merge:
  `gh api -X PATCH repos/{owner}/{repo} -F delete_branch_on_merge=true`
- Protect main, requiring the CI checks (use the job names from ci.yml):
  `gh api -X PUT repos/{owner}/{repo}/branches/main/protection --input protection.json`
  with `required_status_checks` set to the CI job names, `enforce_admins` false,
  `required_pull_request_reviews` null and `restrictions` null.
  Write the JSON file to /tmp, not the repo.

## 5. Ship the setup

Open a PR titled "Set up agent loop" and use `ship-phase` to take it through
review and merge.

## 6. Tell the owner what's left

End with this checklist, ticking what's done:

- [ ] Codex code review turned on for this repo in Codex settings (owner, browser)
- [ ] Any repo settings from step 4 that returned 403 (owner, browser)
