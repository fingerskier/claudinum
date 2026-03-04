'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { resolveTools, expandHome } = require('./config');
const { createWorktree, removeWorktree, writeBashScopeHook, getDiffStats } = require('./worktree');

/**
 * Run a single job: create worktree, execute Claude, collect results.
 * Returns a job result object.
 */
async function runJob(job, repoConfig, defaults, { cumulativeCost = 0, verbose = false, noCleanup = false, date, bashScopes = {} } = {}) {
  const startTime = Date.now();
  const result = {
    name: job.name,
    repo: job.repo,
    status: 'running',
    branch: null,
    worktreePath: null,
    filesChanged: 0,
    fileStat: '',
    diff: '',
    commitLog: '',
    postRunResults: [],
    cost: 0,
    tokens: 0,
    duration: 0,
    error: null,
    budgetExceeded: false,
    claudeOutput: null,
  };

  const repoPath = expandHome(repoConfig.path);
  const baseBranch = repoConfig.base_branch || defaults.base_branch;
  const worktreeRoot = defaults.worktree_root;

  // Compute effective budget
  const jobBudget = job.max_cost_per_job;
  const maxRunBudget = defaults.max_cost_per_run;
  const remaining = maxRunBudget - cumulativeCost;
  const effectiveBudget = Math.min(jobBudget, remaining);

  if (effectiveBudget <= 0) {
    result.status = 'skipped_budget';
    result.error = `Run budget exhausted (spent $${cumulativeCost.toFixed(2)} of $${maxRunBudget.toFixed(2)})`;
    result.duration = 0;
    return result;
  }

  // 1. SETUP — create worktree
  try {
    const { worktreePath, branch } = await createWorktree(repoPath, worktreeRoot, job.name, baseBranch, date);
    result.worktreePath = worktreePath;
    result.branch = branch;
  } catch (err) {
    result.status = 'error';
    result.error = `Failed to create worktree: ${err.message}`;
    result.duration = Date.now() - startTime;
    return result;
  }

  // 2. PREPARE — resolve tools and write scope hook if needed
  const { tools, activeScopes } = resolveTools(job.allowed_tools, bashScopes);

  if (activeScopes.length > 0) {
    writeBashScopeHook(result.worktreePath, activeScopes, bashScopes);
  }

  // Append commit instruction to prompt
  const prompt = (job.prompt || '').trimEnd() +
    '\n\nCommit your changes with descriptive messages before finishing.';

  // 3. EXECUTE — spawn Claude CLI
  try {
    const claudeResult = await executeClaude({
      prompt,
      tools,
      model: job.model,
      budget: effectiveBudget,
      worktreePath: result.worktreePath,
      timeoutMinutes: job.timeout_minutes,
      verbose,
    });

    result.claudeOutput = claudeResult.output;
    result.cost = claudeResult.cost;
    result.tokens = claudeResult.tokens;
    result.budgetExceeded = claudeResult.budgetExceeded;

    if (claudeResult.exitCode !== 0 && !claudeResult.budgetExceeded) {
      result.status = 'error';
      result.error = `Claude exited with code ${claudeResult.exitCode}`;
    } else if (claudeResult.timedOut) {
      result.status = 'timeout';
      result.error = `Job timed out after ${job.timeout_minutes} minutes`;
    } else {
      result.status = claudeResult.budgetExceeded ? 'partial' : 'done';
    }
  } catch (err) {
    result.status = 'error';
    result.error = `Claude execution failed: ${err.message}`;
  }

  // 4. POST-RUN
  if (job.post_run && job.post_run.length > 0 && result.status !== 'error') {
    for (const cmd of job.post_run) {
      try {
        const postResult = await runPostCommand(cmd, result.worktreePath);
        result.postRunResults.push(postResult);
      } catch (err) {
        result.postRunResults.push({
          command: cmd,
          exitCode: 1,
          stdout: '',
          stderr: err.message,
        });
      }
    }
  }

  // 5. COLLECT — gather diffs and stats
  try {
    const stats = await getDiffStats(result.worktreePath, baseBranch);
    result.fileStat = stats.stat;
    result.diff = stats.diff;
    result.commitLog = stats.log;
    // Count files changed from stat output
    const statLines = stats.stat.trim().split('\n').filter(l => l.includes('|'));
    result.filesChanged = statLines.length;
  } catch {
    // Non-fatal
  }

  // 6. TEARDOWN
  if (!noCleanup) {
    try {
      await removeWorktree(repoPath, result.worktreePath);
    } catch {
      // Non-fatal
    }
  }

  result.duration = Date.now() - startTime;
  return result;
}

/**
 * Execute Claude CLI in headless mode.
 */
function executeClaude({ prompt, tools, model, budget, worktreePath, timeoutMinutes, verbose }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p', prompt,
      '--output-format', 'json',
    ];

    if (tools.length > 0) {
      args.push('--allowedTools', tools.join(','));
    }

    if (model) {
      args.push('--model', model);
    }

    if (budget > 0) {
      args.push('--max-budget-usd', String(budget));
    }

    const proc = spawn('claude', args, {
      cwd: worktreePath,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
      if (verbose) {
        process.stderr.write(data);
      }
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
      if (verbose) {
        process.stderr.write(data);
      }
    });

    // Timeout watchdog
    const timeoutMs = timeoutMinutes * 60 * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
      // Hard kill after 10 seconds
      setTimeout(() => proc.kill('SIGKILL'), 10000);
    }, timeoutMs);

    proc.on('close', (code) => {
      clearTimeout(timer);

      // Parse JSON output
      let output = null;
      let cost = 0;
      let tokens = 0;
      let budgetExceeded = false;

      try {
        output = JSON.parse(stdout);

        // Extract cost and token data from Claude JSON output
        if (output) {
          cost = output.total_cost_usd || output.cost_usd || 0;
          tokens = (output.usage?.input_tokens || 0) + (output.usage?.output_tokens || 0);

          if (output.subtype === 'error_max_budget_usd' ||
              output.result?.subtype === 'error_max_budget_usd') {
            budgetExceeded = true;
          }
        }
      } catch {
        // Output may not be valid JSON (e.g., on timeout or error)
        output = stdout;
      }

      resolve({
        exitCode: code || 0,
        output,
        cost,
        tokens,
        timedOut,
        budgetExceeded,
      });
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    // Close stdin
    proc.stdin.end();
  });
}

/**
 * Run a post-run shell command in the worktree.
 */
function runPostCommand(command, cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawn('sh', ['-c', command], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
    }, 5 * 60 * 1000); // 5-minute timeout for post-run commands

    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ command, exitCode: code || 0, stdout, stderr });
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    proc.stdin.end();
  });
}

/**
 * Run all jobs sequentially.
 */
async function runAllJobs(jobs, repos, defaults, options = {}) {
  const { verbose, noCleanup, noReport, onFailure, date, budgetOverride, jobBudgetOverride, noBudget, bashScopes = {} } = options;

  const effectiveDefaults = { ...defaults };
  if (budgetOverride !== undefined) effectiveDefaults.max_cost_per_run = budgetOverride;
  if (noBudget) {
    effectiveDefaults.max_cost_per_run = Infinity;
    effectiveDefaults.max_cost_per_job = Infinity;
  }

  const results = [];
  let cumulativeCost = 0;
  const runStart = Date.now();

  for (const job of jobs) {
    const effectiveJob = { ...job };
    if (jobBudgetOverride !== undefined) effectiveJob.max_cost_per_job = jobBudgetOverride;
    if (noBudget) effectiveJob.max_cost_per_job = Infinity;

    const repoConfig = repos[job.repo];
    if (!repoConfig) {
      results.push({
        name: job.name,
        repo: job.repo,
        status: 'error',
        error: `Repo '${job.repo}' not found in config`,
        duration: 0,
        cost: 0,
        tokens: 0,
        filesChanged: 0,
        fileStat: '',
        diff: '',
        commitLog: '',
        postRunResults: [],
        branch: null,
        worktreePath: null,
        budgetExceeded: false,
        claudeOutput: null,
      });
      if (onFailure === 'abort') break;
      continue;
    }

    // Resolve prompt from file if needed
    if (effectiveJob.prompt_file && !effectiveJob.prompt) {
      try {
        effectiveJob.prompt = fs.readFileSync(
          path.resolve(expandHome(effectiveJob.prompt_file)),
          'utf8'
        );
      } catch (err) {
        results.push({
          name: job.name,
          repo: job.repo,
          status: 'error',
          error: `Failed to read prompt_file: ${err.message}`,
          duration: 0,
          cost: 0,
          tokens: 0,
          filesChanged: 0,
          fileStat: '',
          diff: '',
          commitLog: '',
          postRunResults: [],
          branch: null,
          worktreePath: null,
          budgetExceeded: false,
          claudeOutput: null,
        });
        if (onFailure === 'abort') break;
        continue;
      }
    }

    console.log(`\n▶ Running job: ${job.name} (repo: ${job.repo})`);

    const jobResult = await runJob(effectiveJob, repoConfig, effectiveDefaults, {
      cumulativeCost,
      verbose,
      noCleanup,
      date,
      bashScopes,
    });

    results.push(jobResult);
    cumulativeCost += jobResult.cost;

    const statusIcon = {
      done: '✅',
      partial: '⚠️',
      timeout: '⏰',
      error: '❌',
      skipped_budget: '💰',
    }[jobResult.status] || '❓';

    console.log(`  ${statusIcon} ${jobResult.name}: ${jobResult.status} ($${jobResult.cost.toFixed(2)}, ${jobResult.filesChanged} files)`);

    if (jobResult.error) {
      console.log(`  → ${jobResult.error}`);
    }

    if (onFailure === 'abort' && jobResult.status === 'error') {
      console.log('\n⛔ Aborting remaining jobs (on_failure: abort)');
      break;
    }
  }

  return {
    results,
    totalCost: cumulativeCost,
    duration: Date.now() - runStart,
  };
}

module.exports = {
  runJob,
  runAllJobs,
};
