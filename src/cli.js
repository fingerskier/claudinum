'use strict';

const { Command } = require('commander');
const fs = require('fs');
const path = require('path');
const { loadConfig, validateConfig, CONFIG_TEMPLATE, expandHome } = require('./config');
const { runAllJobs } = require('./runner');
const { generateReport, writeReport, formatDuration } = require('./reporter');
const { cleanWorktrees, listWorktrees } = require('./worktree');

function createCLI() {
  const program = new Command();

  program
    .name('claudinum')
    .description('After-hours Claude Code orchestrator — run jobs while you sleep, review in the morning.')
    .version('1.0.0');

  // ── init ───────────────────────────────────────────
  program
    .command('init')
    .description('Create a claudinum.config.yaml in the current directory')
    .action(() => {
      const configPath = path.join(process.cwd(), 'claudinum.config.yaml');

      if (fs.existsSync(configPath)) {
        console.error('Error: claudinum.config.yaml already exists in this directory.');
        console.error('Delete it first if you want to reinitialize.');
        process.exit(1);
      }

      fs.writeFileSync(configPath, CONFIG_TEMPLATE, 'utf8');
      console.log('Created claudinum.config.yaml');
      console.log('');
      console.log('Next steps:');
      console.log('  1. Add your repos under the "repos" section');
      console.log('  2. Define jobs under the "jobs" section');
      console.log('  3. Run: npx claudinum run');
    });

  // ── list ───────────────────────────────────────────
  program
    .command('list')
    .description('List all configured jobs')
    .option('-c, --config <path>', 'Path to config file', './claudinum.config.yaml')
    .action((opts) => {
      const config = loadConfig(opts.config);
      const { jobs, warnings, errors } = validateConfig(config);

      if (errors.length > 0) {
        console.error('Config errors:');
        errors.forEach(e => console.error(`  ✗ ${e}`));
        process.exit(1);
      }

      if (warnings.length > 0) {
        console.log('Warnings:');
        warnings.forEach(w => console.log(`  ⚠ ${w}`));
        console.log('');
      }

      if (jobs.length === 0) {
        console.log('No jobs configured. Add jobs to your claudinum.config.yaml.');
        return;
      }

      console.log(`Configured jobs (${jobs.length}):\n`);

      const maxNameLen = Math.max(...jobs.map(j => j.name.length));

      for (const job of jobs) {
        const name = job.name.padEnd(maxNameLen);
        const repo = job.repo;
        const timeout = job.timeout_minutes + 'm';
        const budget = '$' + job.max_cost_per_job.toFixed(2);
        const tools = job.allowed_tools.length + ' tools';
        const hasBash = job.allowed_tools.includes('Bash') ? ' [Bash]' : '';
        const hasPostRun = job.post_run.length > 0 ? ` [post-run: ${job.post_run.length}]` : '';

        console.log(`  ${name}  repo:${repo}  timeout:${timeout}  budget:${budget}  ${tools}${hasBash}${hasPostRun}`);
      }

      const totalBudget = jobs.reduce((sum, j) => sum + j.max_cost_per_job, 0);
      console.log(`\nMax total cost: $${totalBudget.toFixed(2)} (per-run limit: $${(config.defaults || {}).max_cost_per_run || 15.00})`);
    });

  // ── run ────────────────────────────────────────────
  program
    .command('run [jobs...]')
    .description('Run all jobs or specific ones by name')
    .option('-c, --config <path>', 'Path to config file', './claudinum.config.yaml')
    .option('-d, --dry-run', 'Show what would run without executing')
    .option('-p, --parallel <n>', 'Override max_parallel from config', parseInt)
    .option('-v, --verbose', 'Show Claude output in real-time')
    .option('--no-report', 'Skip report generation after run')
    .option('--no-cleanup', 'Keep worktrees after completion')
    .option('--budget <amount>', 'Override max_cost_per_run (USD)', parseFloat)
    .option('--job-budget <amount>', 'Override max_cost_per_job for all jobs (USD)', parseFloat)
    .option('--no-budget', 'Disable all cost guardrails')
    .action(async (jobNames, opts) => {
      const config = loadConfig(opts.config);
      const validated = validateConfig(config);

      if (validated.errors.length > 0) {
        console.error('Config errors:');
        validated.errors.forEach(e => console.error(`  ✗ ${e}`));
        process.exit(1);
      }

      if (validated.warnings.length > 0) {
        validated.warnings.forEach(w => console.log(`  ⚠ ${w}`));
      }

      // Filter jobs if specific names given
      let jobs = validated.jobs;
      if (jobNames && jobNames.length > 0) {
        jobs = validated.jobs.filter(j => jobNames.includes(j.name));
        const notFound = jobNames.filter(n => !validated.jobs.some(j => j.name === n));
        if (notFound.length > 0) {
          console.error(`Unknown jobs: ${notFound.join(', ')}`);
          console.error(`Available: ${validated.jobs.map(j => j.name).join(', ')}`);
          process.exit(1);
        }
      }

      if (jobs.length === 0) {
        console.log('No jobs to run.');
        return;
      }

      const defaults = validated.defaults;

      // Dry run
      if (opts.dryRun) {
        console.log('Dry run — would execute:\n');
        const runBudget = opts.budget ?? defaults.max_cost_per_run;
        console.log(`Run budget: $${opts.noBudget ? '∞' : runBudget.toFixed(2)}\n`);

        for (const job of jobs) {
          const jobBudget = opts.jobBudget ?? job.max_cost_per_job;
          const repo = validated.repos[job.repo];
          const repoPath = repo ? expandHome(repo.path) : '(unknown)';
          const baseBranch = repo?.base_branch || defaults.base_branch;

          console.log(`  ▶ ${job.name}`);
          console.log(`    Repo: ${job.repo} (${repoPath})`);
          console.log(`    Base branch: ${baseBranch}`);
          console.log(`    Model: ${job.model}`);
          console.log(`    Timeout: ${job.timeout_minutes}m`);
          console.log(`    Budget: $${opts.noBudget ? '∞' : jobBudget.toFixed(2)}`);
          console.log(`    Tools: ${job.allowed_tools.join(', ')}`);
          if (job.post_run.length > 0) {
            console.log(`    Post-run: ${job.post_run.join('; ')}`);
          }
          console.log('');
        }
        return;
      }

      console.log(`\n🌙 claudinum — starting ${jobs.length} job(s)\n`);

      const runResult = await runAllJobs(jobs, validated.repos, defaults, {
        verbose: opts.verbose,
        noCleanup: !opts.cleanup,
        onFailure: defaults.on_failure,
        budgetOverride: opts.budget,
        jobBudgetOverride: opts.jobBudget,
        noBudget: !opts.budget && opts.noBudget,
        bashScopes: validated.bashScopes,
      });

      console.log(`\n✨ Run complete — ${formatDuration(runResult.duration)}, $${runResult.totalCost.toFixed(2)} total cost`);

      // Generate report
      if (opts.report !== false) {
        const report = generateReport(runResult, defaults);
        const reportPath = writeReport(report, defaults.report_dir);
        console.log(`\n📋 Morning brief: ${reportPath}`);
      }

      // Exit with error if any job failed and on_failure is abort
      const hasErrors = runResult.results.some(r => r.status === 'error');
      if (hasErrors && defaults.on_failure === 'abort') {
        process.exit(1);
      }
    });

  // ── status ─────────────────────────────────────────
  program
    .command('status')
    .description('Show status of running/completed jobs')
    .option('-c, --config <path>', 'Path to config file', './claudinum.config.yaml')
    .action(async (opts) => {
      const config = loadConfig(opts.config);
      const validated = validateConfig(config);
      const defaults = validated.defaults;

      console.log('Overnight worktrees:\n');

      let found = false;
      for (const [repoName, repo] of Object.entries(validated.repos)) {
        const repoPath = expandHome(repo.path);
        if (!fs.existsSync(repoPath)) continue;

        try {
          const worktrees = await listWorktrees(repoPath);
          const overnightWts = worktrees.filter(wt =>
            wt.branch && wt.branch.includes('overnight/')
          );

          if (overnightWts.length === 0) continue;
          found = true;

          console.log(`  ${repoName} (${repoPath}):`);
          for (const wt of overnightWts) {
            const branchName = wt.branch.replace('refs/heads/', '');
            const exists = fs.existsSync(wt.path);
            const status = exists ? '📂 active' : '🌿 branch only';
            console.log(`    ${branchName}  ${status}`);
            if (exists) {
              console.log(`      → ${wt.path}`);
            }
          }
          console.log('');
        } catch {
          // Skip repos that aren't accessible
        }
      }

      if (!found) {
        console.log('  No active overnight worktrees found.');
      }

      // Check for recent reports
      const reportDir = expandHome(defaults.report_dir);
      if (fs.existsSync(reportDir)) {
        const reports = fs.readdirSync(reportDir)
          .filter(f => f.startsWith('morning-brief-'))
          .sort()
          .reverse()
          .slice(0, 5);

        if (reports.length > 0) {
          console.log('Recent reports:\n');
          for (const r of reports) {
            console.log(`  ${path.join(reportDir, r)}`);
          }
        }
      }
    });

  // ── clean ──────────────────────────────────────────
  program
    .command('clean')
    .description('Remove worktrees and optionally branches')
    .option('-c, --config <path>', 'Path to config file', './claudinum.config.yaml')
    .option('--all', 'Also delete overnight branches')
    .action(async (opts) => {
      const config = loadConfig(opts.config);
      const validated = validateConfig(config);
      const defaults = validated.defaults;

      let totalRemoved = 0;

      for (const [repoName, repo] of Object.entries(validated.repos)) {
        const repoPath = expandHome(repo.path);
        if (!fs.existsSync(repoPath)) continue;

        try {
          const removed = await cleanWorktrees(repoPath, defaults.worktree_root, {
            deleteBranches: opts.all,
          });

          if (removed.length > 0) {
            console.log(`${repoName}:`);
            for (const r of removed) {
              const branch = r.branch ? r.branch.replace('refs/heads/', '') : '';
              console.log(`  Removed worktree: ${r.path}`);
              if (opts.all && branch) {
                console.log(`  Deleted branch: ${branch}`);
              }
            }
            totalRemoved += removed.length;
          }
        } catch (err) {
          console.error(`Failed to clean ${repoName}: ${err.message}`);
        }
      }

      if (totalRemoved === 0) {
        console.log('Nothing to clean.');
      } else {
        console.log(`\nCleaned ${totalRemoved} worktree(s).`);
        if (!opts.all) {
          console.log('Branches preserved. Use --all to also delete branches.');
        }
      }
    });

  return program;
}

module.exports = { createCLI };
