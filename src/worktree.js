'use strict';

const fs = require('fs');
const path = require('path');
const simpleGit = require('simple-git');
const { expandHome } = require('./config');

/**
 * Generate the branch name for a job.
 * Format: overnight/<job-name>-<YYYYMMDD>
 */
function branchName(jobName, date) {
  const d = date || new Date();
  const dateStr = d.toISOString().slice(0, 10).replace(/-/g, '');
  return `overnight/${jobName}-${dateStr}`;
}

/**
 * Generate the worktree directory path for a job.
 */
function worktreeDir(worktreeRoot, jobName, date) {
  const d = date || new Date();
  const dateStr = d.toISOString().slice(0, 10).replace(/-/g, '');
  return path.join(expandHome(worktreeRoot), `${jobName}-${dateStr}`);
}

/**
 * Create a git worktree for a job.
 * Returns { worktreePath, branch }
 */
async function createWorktree(repoPath, worktreeRoot, jobName, baseBranch, date) {
  const resolvedRepo = expandHome(repoPath);
  const branch = branchName(jobName, date);
  const wtDir = worktreeDir(worktreeRoot, jobName, date);

  // Ensure worktree root exists
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });

  const git = simpleGit(resolvedRepo);

  // Ensure base branch is up to date (fetch if remote exists)
  try {
    const remotes = await git.getRemotes();
    if (remotes.length > 0) {
      await git.fetch('origin', baseBranch);
    }
  } catch {
    // Fetch failure is non-fatal — use local base branch
  }

  // Create worktree with new branch
  await git.raw([
    'worktree', 'add',
    '-b', branch,
    wtDir,
    baseBranch,
  ]);

  return { worktreePath: wtDir, branch };
}

/**
 * Remove a git worktree.
 */
async function removeWorktree(repoPath, worktreePath) {
  const resolvedRepo = expandHome(repoPath);
  const git = simpleGit(resolvedRepo);

  try {
    await git.raw(['worktree', 'remove', worktreePath, '--force']);
  } catch {
    // If worktree removal fails, try manual cleanup
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
    await git.raw(['worktree', 'prune']);
  }
}

/**
 * List all worktrees for a repo.
 */
async function listWorktrees(repoPath) {
  const resolvedRepo = expandHome(repoPath);
  const git = simpleGit(resolvedRepo);
  const result = await git.raw(['worktree', 'list', '--porcelain']);

  const worktrees = [];
  let current = {};

  for (const line of result.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current.path) worktrees.push(current);
      current = { path: line.slice(9) };
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice(7);
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line === '') {
      if (current.path) worktrees.push(current);
      current = {};
    }
  }
  if (current.path) worktrees.push(current);

  return worktrees;
}

/**
 * Clean all overnight worktrees and optionally their branches.
 */
async function cleanWorktrees(repoPath, worktreeRoot, { deleteBranches = false } = {}) {
  const resolvedRepo = expandHome(repoPath);
  const git = simpleGit(resolvedRepo);
  const removed = [];

  const worktrees = await listWorktrees(repoPath);

  for (const wt of worktrees) {
    // Only clean overnight branches
    if (!wt.branch || !wt.branch.includes('overnight/')) continue;

    const wtRoot = expandHome(worktreeRoot);
    if (!wt.path.startsWith(wtRoot)) continue;

    try {
      await git.raw(['worktree', 'remove', wt.path, '--force']);
    } catch {
      if (fs.existsSync(wt.path)) {
        fs.rmSync(wt.path, { recursive: true, force: true });
      }
    }

    if (deleteBranches && wt.branch) {
      const branchRef = wt.branch.replace('refs/heads/', '');
      try {
        await git.raw(['branch', '-D', branchRef]);
      } catch {
        // Branch may already be deleted
      }
    }

    removed.push({ path: wt.path, branch: wt.branch });
  }

  await git.raw(['worktree', 'prune']);

  return removed;
}

/**
 * Write .claude/settings.json with a scoped Bash hook into a worktree.
 * Restricts Bash usage to commands matching the union of all active scope patterns.
 *
 * @param {string} worktreePath - Path to the worktree
 * @param {string[]} activeScopes - Scope names active for this job (e.g. ['Git', 'Flutter'])
 * @param {Object} bashScopes - Map of scope name → pattern arrays
 */
function writeBashScopeHook(worktreePath, activeScopes, bashScopes) {
  const claudeDir = path.join(worktreePath, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });

  // Collect all patterns from active scopes
  const allPatterns = [];
  for (const scope of activeScopes) {
    const patterns = bashScopes[scope];
    if (patterns) {
      allPatterns.push(...patterns);
    }
  }

  // Build combined regex: (pattern1)|(pattern2)|...
  const combinedPattern = allPatterns.map(p => `(${p})`).join('|');
  // Escape for embedding in a JS string inside a shell command
  const escapedPattern = combinedPattern.replace(/\\/g, '\\\\');

  const scopeList = activeScopes.join(', ');

  const settings = {
    hooks: {
      preToolUse: [
        {
          matcher: "Bash",
          hook: {
            type: "command",
            command: `node -e "const cmd = JSON.parse(process.argv[1] || '{}').input?.command || ''; const safe = new RegExp('${escapedPattern}').test(cmd.trim()); if (!safe) { console.log(JSON.stringify({decision: 'block', reason: 'Command not allowed. Active scopes: ${scopeList}. Full Bash access was not granted for this job.'})); } else { console.log(JSON.stringify({decision: 'allow'})); }" "$CLAUDE_TOOL_INPUT"`
          }
        }
      ]
    }
  };

  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify(settings, null, 2),
    'utf8'
  );
}

/**
 * Get diff stats for a branch against its base.
 */
async function getDiffStats(worktreePath, baseBranch) {
  const git = simpleGit(worktreePath);

  let stat = '';
  let diff = '';
  let log = '';

  try {
    stat = await git.raw(['diff', baseBranch, '--stat']);
  } catch { /* empty */ }

  try {
    diff = await git.raw(['diff', baseBranch]);
  } catch { /* empty */ }

  try {
    log = await git.raw(['log', '--oneline', `${baseBranch}..HEAD`]);
  } catch { /* empty */ }

  return { stat, diff, log };
}

module.exports = {
  branchName,
  worktreeDir,
  createWorktree,
  removeWorktree,
  listWorktrees,
  cleanWorktrees,
  writeBashScopeHook,
  getDiffStats,
};
