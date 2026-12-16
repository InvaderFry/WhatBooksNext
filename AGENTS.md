# AGENTS.md

Personal, single-user app built for Windows. Read `CLAUDE.md`, `PLAN.md` and
`PROGRESS.md` for context, commands and current phase.

## Code Review Rules

Severity context: this is a personal app, not a multi-tenant service. Don't flag
missing auth, rate limiting or scale concerns unless the change exposes the app
beyond localhost.

Flag (P0/P1):

- Data loss or corruption: the app's own data, or the user's files.
- Behaviour that breaks on Windows: path separators, drive letters, case
  insensitivity, file locks, long paths, launcher scripts.
- Unhandled errors that crash the app where one bad input should be skipped.
- Changes that contradict `PLAN.md` without updating it.
- New logic with no tests.
- Anything that would block shipping the phase named in the PR description.

Don't flag: formatting (the formatter and linter handle it), naming preferences,
or refactors unrelated to the PR.

### whatBooksNext rules

- The library is read-only: nothing may write, move or delete files in the owner's library folders.
- Owner corrections (`user_item` data, merges, splits, matches) must never be overwritten by scans,
  lookups or imports. Flag any path that can.
- Never invent ratings, dates, ids or lengths: unknown stays unknown.
- The repo is public: flag real filenames, book titles from the owner's library, backups or API keys.
  Tests and fixtures use invented names. API keys live only in the `secrets` table.
- A new table needs a backup entry (or a commented exclusion) and a row in the restore regression test.
  Schema changes go in a new numbered migration; `001_init.sql` is never edited.
- Parser, matcher or stage changes need `PARSER_VERSION`, `MATCH_VERSION` or `STAGE_VERSIONS` raised.
- Tests must not call the network; they replay `fixtures/sources/`.
- Windows: paths, drive letters, long paths, file locks, PowerShell helper and `.bat` files (CRLF).

### Plan reviews

When a PR changes only `PLAN.md` or `docs/`, review it as a plan: missing steps,
wrong order, risky assumptions, over-engineering, untestable items, and anything
that won't work on Windows.
