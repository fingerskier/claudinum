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
  max_parallel: 3
  timeout_minutes: 30
  worktree_root: /tmp/claudinum
  report_dir: ~/morning-briefs
  model: claude-sonnet-4-5-20250929   # default model for jobs
  on_failure: continue                 # continue | abort

repos:
  spectrum:
    path: ~/projects/spectrum-app
    base_branch: develop
  os-firmware:
    path: ~/projects/os-firmware
  member-api:
    path: ~/projects/member-api

jobs:
  # ── Test Generation ──────────────────────────
  - name: spectrum-test-coverage
    repo: spectrum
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
    post_run:
      - npm test -- --bail

  # ── Documentation ────────────────────────────
  - name: firmware-docs
    repo: os-firmware
    prompt: |
      Scan all modules in src/ and update or create JSDoc comments
      for any exported function that is missing documentation.
      Follow the existing documentation style in the codebase.
    # uses defaults for allowed_tools (no Bash)

  # ── Code Quality ─────────────────────────────
  - name: spectrum-lint-fixes
    repo: spectrum
    prompt: |
      Run through src/ and fix any ESLint violations that can be
      auto-fixed. For violations that require judgment, add a
      TODO comment with the rule name and a suggested fix.
    timeout_minutes: 20

  # ── Spec Drift Audit ─────────────────────────
  - name: spec-audit
    repo: spectrum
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
    repo: spectrum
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
npx claudinum run spectrum-test-coverage firmware-docs

# Dry run to see what would happen
npx claudinum run --dry-run

# Check on running jobs (in another terminal)
npx claudinum status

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

2. EXECUTE
   ├── claude -p "<prompt>" \
   │     --allowedTools "<tools>" \
   │     --model "<model>" \
   │     --output-format json \
   │     > session.json 2>&1
   ├── Timeout watchdog (kill after N minutes)
   └── Capture exit code

3. POST-RUN (if configured)
   ├── Run post_run commands in worktree
   ├── Capture stdout/stderr and exit codes
   └── Include results in report

4. COLLECT
   ├── git diff <base-branch> --stat → file summary
   ├── git diff <base-branch>        → full diff
   ├── git log --oneline <base-branch>..HEAD (if Claude committed)
   └── Store all artifacts in job result object

5. TEARDOWN
   ├── git worktree remove <worktree-dir>
   └── Branch preserved for review: overnight/<job-name>-<date>
```

---

## Morning Brief Format

One file to review over coffee. Everything claudinum did overnight, at a glance.

```markdown
# ☀️ Morning Brief — March 2, 2026

**Run started:** 11:00 PM · **Completed:** 2:47 AM · **Duration:** 3h 47m

## Summary

| Job | Repo | Status | Files Changed | Tests |
|-----|------|--------|---------------|-------|
| spectrum-test-coverage | spectrum | ✅ Done | 12 files | 47 pass, 0 fail |
| firmware-docs | os-firmware | ✅ Done | 23 files | — |
| spectrum-lint-fixes | spectrum | ✅ Done | 8 files | — |
| spec-audit | spectrum | ✅ Done | 1 file | — |
| member-api-deps | member-api | ⚠️ Partial | 3 files | 112 pass, 2 fail |

---

## spectrum-test-coverage
**Branch:** `overnight/spectrum-test-coverage-20260302`
**Duration:** 42 minutes · **Claude tokens:** 48,230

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
→ `git checkout overnight/spectrum-test-coverage-20260302`
→ `git diff develop --stat`

---

## member-api-deps
**Branch:** `overnight/member-api-deps-20260302`
**Duration:** 58 minutes · **Claude tokens:** 62,100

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

## Cleanup

When you're done reviewing:
```bash
# Merge what you want
git merge overnight/spectrum-test-coverage-20260302

# Clean up everything
npx claudinum clean
```
```

---

## Integration Points

### Dude RAG (MCP)

claudinum can optionally pull jobs from your dude system:

```yaml
# claudinum.config.yaml
sources:
  dude:
    enabled: true
    filter:
      kind: [todo, issue]
      status: open
      tags: [overnight-safe]
    auto_assign_repo: true  # match project name to repo key
```

When `dude` sourcing is enabled, `claudinum run` will:
1. Query dude for matching records
2. Convert each record into a job (title → job name, body → prompt)
3. Run them alongside any statically configured jobs
4. Update dude record status to `resolved` on success (with a note)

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

The entire safety story rests on three pillars:

### 1. Git Worktree Isolation
Every job runs in a disposable worktree branched off the base. Your working directory and main/develop branches are never touched. If anything goes wrong, `git branch -D` is the nuclear option.

### 2. Tool Scoping via `--allowedTools`
The default tool set (`Edit, Write, Read, Glob, Grep, LS`) gives Claude full file read/write access but **no shell execution**. This means:
- ✅ Can read any file in the repo
- ✅ Can create and edit files
- ✅ Can search with glob/grep
- ❌ Cannot run `npm install`, `rm -rf`, or any process
- ❌ Cannot access the network
- ❌ Cannot touch git (no commits, pushes, or branch operations)

Jobs that need Bash (for running tests, checking coverage, etc.) opt in explicitly and should be reviewed more carefully.

### 3. Timeout Enforcement
Every job has a hard timeout. If Claude gets stuck in a loop or goes off the rails, the process is killed and the partial work is still captured in the report for review.

### What claudinum Will Never Do
- Push to any remote
- Modify your working branch or worktree
- Run without an explicit config file
- Auto-merge anything
- Touch repos or branches not specified in config

---

## Implementation Plan

### Phase 1: Core (MVP)
- [ ] `npx claudinum init` — generate config template
- [ ] Config parser and validator (YAML → typed job objects)
- [ ] Worktree lifecycle management (create, teardown, clean)
- [ ] Single-job runner (Claude Code headless via `-p`)
- [ ] `npx claudinum run` — sequential job execution
- [ ] Basic morning brief generation (diffs + stats, no Claude summary)
- [ ] `npx claudinum clean` — remove worktrees and branches

### Phase 2: Polish
- [ ] Parallel job execution with concurrency limit
- [ ] `npx claudinum add` — interactive job builder
- [ ] `npx claudinum status` — real-time job monitoring
- [ ] Post-run commands with test result capture
- [ ] Timeout enforcement with graceful + hard kill
- [ ] Claude-generated summaries in the morning brief
- [ ] `--dry-run` support
- [ ] `prompt_file` support for external prompt files

### Phase 3: Integrations
- [ ] Dude RAG sourcing (pull jobs from MCP records)
- [ ] Dude status updates on completion
- [ ] Cron-friendly logging and exit codes
- [ ] Notification hooks (email, file, webhook)
- [ ] `npx claudinum report` — regenerate/customize reports
- [ ] Per-job model override support
- [ ] Job dependencies (run B only if A succeeds)

### Phase 4: Advanced
- [ ] Job templates (reusable parameterized jobs)
- [ ] History tracking (compare tonight's run to last night's)
- [ ] Cost estimation and token tracking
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

1. **Commit strategy** — Should Claude commit within the worktree, or should claudinum do a single commit of all changes post-run? Leaning toward claudinum committing so the diff is always clean against base.

2. **MCP tools in headless mode** — Can `--allowedTools` whitelist MCP tools like `mcp__dude__search`? If so, some jobs could query dude for context during execution. Needs testing.

3. **Multi-repo prompts** — Some tasks (like "update the API client in spectrum to match the new member-api endpoints") span repos. Could use symlinks in the worktree or a shared context file. Needs design.

4. **Resumability** — If a run is interrupted (power loss, crash), should claudinum be able to resume? The worktrees would still exist, but Claude's session state would be lost. Probably just re-run failed jobs.

5. **Cost guardrails** — Should there be a max-tokens-per-job or max-cost-per-run config option? Overnight runs against large codebases could get expensive.
