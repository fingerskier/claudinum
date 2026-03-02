# claudinum

> After-hours Claude Code orchestrator — run jobs while you sleep, review in the morning.

## Overview

**claudinum** is a CLI tool (distributed via `npx`) that orchestrates multiple headless Claude Code sessions overnight using isolated git worktrees.
Each job runs in its own sandboxed branch with scoped tool permissions.
When all jobs complete, claudinum generates a single morning brief — a consolidated report of everything that happened, what changed, and what needs your attention.

The core philosophy: **Claude gets free rein, you get zero risk.**
Every job runs against a disposable worktree branched off your chosen base.
If the output is garbage, delete the branch.
If it's good, merge it.

---

## Architecture

```
claudinum
├── CLI (npx claudinum)
│   ├── init          — scaffold a claudinum.config.yaml
│   ├── add           — add a job interactively
│   ├── run           — execute all jobs (or a subset)
│   ├── status        — check running/completed jobs
│   ├── report        — regenerate the morning brief
│   └── clean         — remove worktrees and branches
│
├── Orchestrator
│   ├── Config loader (YAML)
│   ├── Job scheduler (sequential or parallel)
│   ├── Worktree manager (create/teardown)
│   └── Claude Code runner (headless -p mode)
│
├── Reporter
│   ├── Diff collector (per-job)
│   ├── Test runner (optional, per-job)
│   ├── Claude summarizer (optional)
│   └── Markdown report generator
│
└── Output
    ├── morning-brief-YYYYMMDD.md
    ├── per-job logs (JSON from Claude)
    └── per-job diffs
```

---

## Config File

`claudinum.config.yaml` lives in your project root (or wherever you want to run from). It defines repos, defaults, and jobs.

```yaml
# claudinum.config.yaml

defaults:
  base_branch: main
  allowed_tools:
    - Edit
    - Write
    - Read
    - Glob
    - Grep
    - LS
    - Git   # scoped git operations (add, commit, status, diff, log)
    # MCP tools (Reqall read-only — remove if not using Reqall)
    - mcp__reqall__search
    - mcp__reqall__get_record
    - mcp__reqall__list_records
    - mcp__reqall__list_projects
    - mcp__reqall__list_links
    - mcp__reqall__impact
  max_parallel: 3
  timeout_minutes: 30
  worktree_root: /tmp/claudinum
  report_dir: ~/morning-briefs
  model: claude-sonnet-4-5-20250929   # default model for jobs
  on_failure: continue                 # continue | abort

  # ── Cost Guardrails ────────────────────────────
  #
  # max_cost_per_job: Maximum USD a single job can spend.
  #   Passed to Claude CLI via --max-budget-usd.
  #   When hit, the job stops and partial work is preserved.
  #
  # max_cost_per_run: Maximum total USD across ALL jobs in a single run.
  #   Tracked by the orchestrator. When exhausted, remaining jobs are skipped.
  #
  # Defaults tuned for Claude Max plan (~$100/mo API-equivalent).
  # For Claude Pro ($20/mo): try max_cost_per_job: 0.50, max_cost_per_run: 3.00
  # For API pay-as-you-go: set based on your monthly budget / expected runs
  #
  max_cost_per_job: 2.00              # USD per job (default)
  max_cost_per_run: 15.00             # USD per run (all jobs combined)

repos:
  flarn:
    path: ~/projects/flarn-app
    base_branch: develop
  my-firmware:
    path: ~/projects/my-firmware
  member-api:
    path: ~/projects/member-api

jobs:
  # ── Test Generation ──────────────────────────
  - name: flarn-test-coverage
    repo: flarn
    prompt: |
      Review the modules in src/hardware/ and generate Jest unit tests
      for any module that has less than 50% test coverage. Focus on
      edge cases around actuator safety limits and load cell readings.
      Place tests adjacent to source files with .test.js suffix.
    allowed_tools:
      - Edit
      - Write
      - Read
      - Glob
      - Grep
      - LS
      - Bash  # needed for running coverage checks
    timeout_minutes: 45
    max_cost_per_job: 4.00    # this job is expected to be expensive
    post_run:
      - npm test -- --bail

  # ── Documentation ────────────────────────────
  - name: firmware-docs
    repo: my-firmware
    prompt: |
      Scan all modules in src/ and update or create JSDoc comments
      for any exported function that is missing documentation.
      Follow the existing documentation style in the codebase.
    # uses defaults for allowed_tools (no Bash)

  # ── Code Quality ─────────────────────────────
  - name: flarn-lint-fixes
    repo: flarn
    prompt: |
      Run through src/ and fix any ESLint violations that can be
      auto-fixed. For violations that require judgment, add a
      TODO comment with the rule name and a suggested fix.
    timeout_minutes: 20

  # ── Spec Drift Audit ─────────────────────────
  - name: spec-audit
    repo: flarn
    prompt: |
      Compare the architectural specs in docs/architecture/ against
      the actual implementation in src/. Generate a report as
      AUDIT.md in the repo root listing any drift between spec
      and implementation, organized by module.
    allowed_tools:
      - Read
      - Write
      - Glob
      - Grep
      - LS
    # Read-only except for the report file

  # ── Dependency Updates ───────────────────────
  - name: member-api-deps
    repo: member-api
    prompt: |
      Check package.json for any dependencies with known security
      vulnerabilities or that are more than 2 major versions behind.
      Update them one at a time, running tests after each update.
      If tests fail, revert that update and note it in UPDATES.md.
    allowed_tools:
      - Edit
      - Write
      - Read
      - Glob
      - Grep
      - LS
      - Bash
    timeout_minutes: 60
    post_run:
      - npm test

  # ── Prompt-from-file ─────────────────────────
  - name: custom-refactor
    repo: flarn
    prompt_file: ./prompts/refactor-session-manager.md
    # For complex prompts, keep them in separate files
```

### Config Features

- **`repos`** — Define once, reference by name. Each repo can override the default base branch.
- **`defaults`** — Sensible defaults so most jobs only need `name`, `repo`, and `prompt`.
- **`allowed_tools`** — Per-job tool scoping. The default set has no `Bash`, meaning Claude can only read/write files. Jobs that need shell access opt in explicitly.
- **`post_run`** — Shell commands to run in the worktree after Claude finishes. Test results feed into the report.
- **`prompt_file`** — For complex multi-paragraph prompts, reference an external markdown file.
- **`timeout_minutes`** — Kill jobs that run too long. Essential for overnight unattended runs.
- **`model`** — Override the Claude model per-job or globally if needed.
- **MCP tools** — Any MCP tool can be included in `allowed_tools` using its full identifier (e.g., `mcp__reqall__search`). MCP tools pass through directly to `--allowedTools` with no translation. The MCP server must be configured in the user's Claude Code environment (`claude mcp add`); claudinum does not manage MCP server configuration. Read-only MCP tools (search, get, list) are included in the defaults for Reqall. Write and delete MCP tools are permitted but trigger a validation warning, since they modify external state that is not reversible via git branch deletion. See "MCP Tool Safety Tiers" in the Safety Model.
- **`Git` pseudo-tool** — The `Git` entry in `allowed_tools` is not a native Claude Code tool. claudinum translates it into scoped Bash access restricted to safe git commands (`git add`, `git commit`, `git status`, `git diff`, `git log`). Implementation: claudinum adds `Bash` to the `--allowedTools` flag and writes a `.claude/settings.json` in the worktree with a hook that rejects any Bash command not matching the safe git subset. If a job also explicitly includes `Bash` in its own `allowed_tools`, the hook is not applied — full Bash access is granted. Claude is instructed (via an appended prompt suffix) to commit its changes with descriptive messages before finishing. Unlike `Git`, MCP tool identifiers are native Claude Code tool names and pass through to `--allowedTools` without translation.
- **`max_cost_per_job`** / **`max_cost_per_run`** — USD-based cost guardrails. Per-job limits are enforced natively by the Claude CLI via `--max-budget-usd`. Per-run limits are tracked by the orchestrator — when the cumulative cost across completed jobs reaches the budget, remaining jobs are skipped. Both are set globally in `defaults` and can be overridden per-job (per-job only for `max_cost_per_job`). When running jobs in parallel, the per-run budget acts as a soft ceiling since concurrent jobs share the same "remaining budget" snapshot at batch-launch time.

---

## CLI Interface

```
npx claudinum <command> [options]

Commands:
  init                    Create a claudinum.config.yaml in the current directory
  add                     Interactively add a new job to the config
  run [jobs...]           Run all jobs or specific ones by name
  status                  Show status of running/completed jobs
  report [date]           Regenerate morning brief for a given date
  clean [--all]           Remove worktrees and optionally branches
  list                    List all configured jobs

Options:
  -c, --config <path>     Path to config file (default: ./claudinum.config.yaml)
  -d, --dry-run           Show what would run without executing
  -j, --jobs <names>      Comma-separated job names to run
  -p, --parallel <n>      Override max_parallel from config
  -v, --verbose           Show Claude output in real-time
  --no-report             Skip report generation after run
  --no-cleanup            Keep worktrees after completion
  --budget <amount>       Override max_cost_per_run for this run (USD)
  --job-budget <amount>   Override max_cost_per_job for all jobs this run (USD)
  --no-budget             Disable all cost guardrails for this run
```

### Usage Examples

```bash
# First time setup
npx claudinum init

# Add a job interactively
npx claudinum add

# Run everything
npx claudinum run

# Run specific jobs
npx claudinum run flarn-test-coverage firmware-docs

# Dry run to see what would happen
npx claudinum run --dry-run

# Check on running jobs (in another terminal)
npx claudinum status

# Override run budget for a one-off expensive run
npx claudinum run --budget 30.00

# Run one expensive job with a higher per-job budget
npx claudinum run custom-refactor --job-budget 10.00

# Clean up after reviewing
npx claudinum clean
```

---

## Job Execution Flow

```
For each job:

1. SETUP
   ├── Resolve repo path from config
   ├── git worktree add -b overnight/<job-name>-<date> <worktree-dir> <base-branch>
   └── cd into worktree

2. PREPARE
   ├── If Git in allowed_tools: write .claude/settings.json with Bash→git hook
   ├── MCP tools in allowed_tools: pass through directly (no translation needed)
   ├── Validate MCP tools: warn on write/delete tier tools
   ├── Append commit instruction to prompt:
   │     "Commit your changes with descriptive messages before finishing."
   └── If job has explicit Bash: skip hook (full Bash access)

3. EXECUTE
   ├── Compute effective budget:
   │     job_budget = job.max_cost_per_job ?? defaults.max_cost_per_job
   │     remaining  = max_cost_per_run - cumulative_cost_so_far
   │     effective  = min(job_budget, remaining)
   ├── If effective <= 0: skip job with status "skipped_budget"
   ├── claude -p "<prompt>" \
   │     --allowedTools "<tools>" \
   │     --model "<model>" \
   │     --max-budget-usd <effective> \
   │     --output-format json \
   │     > session.json 2>&1
   ├── Timeout watchdog (kill after N minutes)
   └── Capture exit code

4. POST-RUN (if configured)
   ├── Run post_run commands in worktree
   ├── Capture stdout/stderr and exit codes
   └── Include results in report

5. COLLECT
   ├── Parse session.json for result
   ├── Extract total_cost_usd and usage (input/output tokens)
   ├── Detect budget-exceeded: result.subtype === "error_max_budget_usd"
   ├── cumulative_cost_so_far += total_cost_usd
   ├── git diff <base-branch> --stat → file summary
   ├── git diff <base-branch>        → full diff
   ├── git log --oneline <base-branch>..HEAD → commit history
   └── Store all artifacts + cost data in job result object

6. TEARDOWN
   ├── git worktree remove <worktree-dir>
   └── Branch preserved for review: overnight/<job-name>-<date>
```

---

## Morning Brief Format

One file to review over coffee. Everything claudinum did overnight, at a glance.

```markdown
# ☀️ Morning Brief — March 2, 2026

**Run started:** 11:00 PM · **Completed:** 2:47 AM · **Duration:** 3h 47m
**Total cost:** $8.47 of $15.00 budget (56%)

## Summary

| Job | Repo | Status | Files Changed | Tests | Cost |
|-----|------|--------|---------------|-------|------|
| flarn-test-coverage | flarn | ✅ Done | 12 files | 47 pass, 0 fail | $2.14 |
| firmware-docs | my-firmware | ✅ Done | 23 files | — | $1.23 |
| flarn-lint-fixes | flarn | ✅ Done | 8 files | — | $0.87 |
| spec-audit | flarn | ✅ Done | 1 file | — | $0.56 |
| member-api-deps | member-api | ⚠️ Partial | 3 files | 112 pass, 2 fail | $3.67 |
| overnight-refactor | utils-lib | ❌ Unable to run | — | — | — |

---

## flarn-test-coverage
**Branch:** `overnight/flarn-test-coverage-20260302`
**Duration:** 42 minutes · **Cost:** $2.14 of $4.00 budget · **Tokens:** 48,230

### What changed
- Created 12 new test files covering hardware control modules
- Total new test cases: 47
- Focus areas: actuator limit validation, load cell calibration bounds

### Files
```
 src/hardware/actuator.test.js       | 124 +++
 src/hardware/loadcell.test.js       | 89 +++
 src/hardware/safety-interlock.test.js | 156 +++
 ... (9 more files)
```

### Test Results
```
Test Suites: 12 passed, 12 total
Tests:       47 passed, 47 total
```

### Review action
→ `git checkout overnight/flarn-test-coverage-20260302`
→ `git diff develop --stat`

---

## member-api-deps
**Branch:** `overnight/member-api-deps-20260302`
**Duration:** 58 minutes · **Cost:** $3.67 of $2.00 budget · **Tokens:** 62,100

### What changed
- Updated express 4.18 → 4.21 ✅
- Updated mongoose 7.x → 8.x ✅
- Attempted jsonwebtoken update → tests failed, reverted ⚠️

### Test Results
```
Test Suites: 14 passed, 2 failed, 16 total
Tests:       112 passed, 2 failed, 114 total

FAILED:
  auth.test.js > token refresh > should handle expired tokens
  auth.test.js > token refresh > should reject malformed tokens
```

### Notes from Claude
> The jsonwebtoken 10.x update introduces breaking changes in the
> verify() API. The failing tests use a callback pattern that was
> removed. See UPDATES.md for details and a migration path.

### Review action
→ `git checkout overnight/member-api-deps-20260302`
→ Review UPDATES.md for migration notes

---

## overnight-refactor
**Branch:** `overnight/overnight-refactor-20260302`
**Status:** ❌ Unable to run — process interrupted

### Review action
→ Worktree may contain partial work: `git checkout overnight/overnight-refactor-20260302`
→ Re-run: `npx claudinum run overnight-refactor`

---

## Cost Summary

| Metric | Value |
|--------|-------|
| Total cost | $8.47 |
| Run budget | $15.00 |
| Budget used | 56% |
| Most expensive job | member-api-deps ($3.67) |
| Average cost per job | $1.69 |

---

## Cleanup

When you're done reviewing:
```bash
# Merge what you want
git merge overnight/flarn-test-coverage-20260302

# Clean up everything
npx claudinum clean
```
```

---

## Integration Points

### Reqall RAG (MCP)

claudinum can optionally pull jobs from your reqall system:

```yaml
# claudinum.config.yaml
sources:
  reqall:
    enabled: true
    filter:
      kind: [todo, issue]
      status: open
      tags: [overnight-safe]
    auto_assign_repo: true  # match project name to repo key
    allowed_tools_extra:
      - mcp__reqall__upsert_record   # update record status on completion
```

When `reqall` sourcing is enabled, `claudinum run` will:
1. Query reqall for matching records
2. Convert each record into a job (title → job name, body → prompt)
3. Run them alongside any statically configured jobs
4. Update reqall record status to `resolved` on success (with a note)

Reqall-sourced jobs inherit the default `allowed_tools`, which includes Reqall read tools. The `allowed_tools_extra` list adds additional tools for sourced jobs only — typically `mcp__reqall__upsert_record` so Claude can mark the record as resolved after completing the work.

### Cron / Scheduler

```bash
# crontab -e
# Run claudinum at 11 PM every weeknight
0 23 * * 1-5 cd /path/to/project && npx claudinum run >> /var/log/claudinum.log 2>&1
```

### Notifications

```yaml
# claudinum.config.yaml
notifications:
  on_complete:
    # Email the brief (via local sendmail or an SMTP relay)
    email:
      to: matt@example.com
      subject: "claudinum: Morning Brief for {date}"
    # Or just write to a well-known location
    file:
      path: ~/Desktop/morning-brief.md
```

---

## Safety Model

The entire safety story rests on five pillars:

### 1. Git Worktree Isolation
Every job runs in a disposable worktree branched off the base.
Your working directory and main/develop branches are never touched.
If anything goes wrong, `git branch -D` is the nuclear option.

### 2. Tool Scoping via `--allowedTools`
The default tool set (`Edit, Write, Read, Glob, Grep, LS, Git` plus Reqall read-only MCP tools) gives Claude full file read/write access, scoped git operations, and read-only access to Reqall. This means:
- ✅ Can read any file in the repo
- ✅ Can create and edit files
- ✅ Can search with glob/grep
- ✅ Can `git add`, `git commit`, `git status`, `git diff`, `git log`
- ✅ Can query Reqall for context (search, get, list — read-only)
- ❌ Cannot run `npm install`, `rm -rf`, or any arbitrary process
- ❌ Cannot modify external services (MCP write/delete tools require explicit opt-in)
- ❌ Cannot `git push`, `git branch -D`, `git reset --hard`, or any destructive git operation

The `Git` permission is enforced via a `.claude/settings.json` hook in the worktree that restricts Bash to the safe git subset. Jobs that need full Bash (for running tests, installing deps, etc.) opt in explicitly — in that case the hook is not applied and should be reviewed more carefully.

### 3. Timeout Enforcement
Every job has a hard timeout.
If Claude gets stuck in a loop or goes off the rails, the process is killed and the partial work is still captured in the report for review.

### 4. MCP Tool Safety Tiers

MCP tools access external services outside the git worktree boundary. Unlike file edits, MCP operations cannot be undone by deleting a branch. claudinum classifies MCP tools into three tiers:

| Tier | Operations | In defaults? | Validation |
|------|-----------|-------------|------------|
| **Read** | search, get, list, impact | Yes | None |
| **Write** | upsert, create, update | No | Warning at config validation |
| **Delete** | delete | No | Strong warning at config validation |

The default `allowed_tools` includes only read-tier Reqall MCP tools. Jobs that need write access opt in explicitly, just like jobs that need Bash. Delete tools are never in defaults and always produce a warning.

MCP servers must be configured in the user's Claude Code environment (via `claude mcp add` or settings files). claudinum passes MCP tool names to `--allowedTools` and relies on Claude Code to resolve them. If an MCP server is not configured, the tool is simply unavailable during execution.

Tier classification uses a naming-convention heuristic: tool names containing `delete` are delete-tier, names containing `upsert`, `create`, `update`, `write`, `push`, or `send` are write-tier, and everything else is read-tier.

### 5. Cost Guardrails

Overnight runs are unattended and can accumulate significant cost. claudinum enforces budget limits at two levels:

- **Per-job:** Passed directly to the Claude CLI via `--max-budget-usd`. When a job hits its budget, Claude stops and any partial work remains in the worktree for review. The default is $2.00 per job.
- **Per-run:** Tracked by the orchestrator. When cumulative cost across completed jobs reaches the run budget, remaining jobs are skipped (not killed mid-execution). The default is $15.00 per run.

In parallel mode, the per-run budget is a soft ceiling — concurrent jobs share the same "remaining budget" snapshot at batch-launch time, so the actual total may overshoot by up to `(max_parallel - 1) * max_cost_per_job`.

Both limits are optional but enabled by default. The morning brief reports exact cost and token usage for every job regardless of whether limits are configured.

Budget-exceeded jobs are treated as partial completions (like timeouts), not failures — `on_failure: abort` does not trigger. Skipped-budget jobs are similarly non-fatal.

### What claudinum Will Never Do
- Push to any remote
- Modify your working branch or worktree
- Run without an explicit config file
- Auto-merge anything
- Touch repos or branches not specified in config
- Auto-grant MCP write or delete permissions

---

## Implementation Plan

### Phase 1: Core (MVP)
- [ ] `npx claudinum init` — generate config template (includes Reqall MCP defaults)
- [ ] Config parser and validator (YAML → typed job objects, MCP tool tier validation)
- [ ] Worktree lifecycle management (create, teardown, clean)
- [ ] Single-job runner (Claude Code headless via `-p`)
- [ ] `npx claudinum run` — sequential job execution
- [ ] Cost guardrails: pass `--max-budget-usd` per-job, track cumulative cost per-run
- [ ] Basic morning brief generation (diffs + stats + cost, no Claude summary)
- [ ] `npx claudinum clean` — remove worktrees and branches

### Phase 2: Polish
- [ ] Parallel job execution with concurrency limit
- [ ] `npx claudinum add` — interactive job builder
- [ ] `npx claudinum status` — real-time job monitoring
- [ ] Post-run commands with test result capture
- [ ] Timeout enforcement with graceful + hard kill
- [ ] Claude-generated summaries in the morning brief
- [ ] `--dry-run` support (includes budget display per job)
- [ ] `--budget`, `--job-budget`, `--no-budget` CLI overrides
- [ ] Cost summary section in morning brief
- [ ] `prompt_file` support for external prompt files

### Phase 3: Integrations
- [ ] Reqall RAG sourcing (pull jobs from MCP records)
- [ ] Reqall status updates on completion
- [ ] MCP server availability check in `--dry-run` mode
- [ ] Reqall-sourced job `allowed_tools_extra` support
- [ ] Cron-friendly logging and exit codes
- [ ] Notification hooks (email, file, webhook)
- [ ] `npx claudinum report` — regenerate/customize reports
- [ ] Per-job model override support
- [ ] Job dependencies (run B only if A succeeds)

### Phase 4: Advanced
- [ ] Job templates (reusable parameterized jobs)
- [ ] History tracking (compare tonight's run to last night's)
- [ ] Cost history and trend tracking (compare spending across runs)
- [ ] Web UI for morning brief (local dev server)
- [ ] Multi-repo jobs (prompt spans multiple repos)
- [ ] Smart scheduling (estimate job duration, optimize order)

---

## Tech Stack

- **Runtime:** Node.js (for npx distribution)
- **CLI framework:** Commander.js or yargs
- **Config:** yaml (js-yaml)
- **Git operations:** simple-git
- **Claude execution:** child_process spawn of `claude` CLI
- **Report generation:** Template literals → Markdown
- **Distribution:** npm package (`npx claudinum`)

---

## Open Questions

(None remaining.)
