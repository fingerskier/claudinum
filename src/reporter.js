'use strict';

const fs = require('fs');
const path = require('path');
const { expandHome } = require('./config');

/**
 * Format milliseconds to a human-readable duration string.
 */
function formatDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    const remainMinutes = minutes % 60;
    return `${hours}h ${remainMinutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m`;
  }
  return `${seconds}s`;
}

/**
 * Format a date for display.
 */
function formatDate(date) {
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/**
 * Format a time for display.
 */
function formatTime(date) {
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * Get the status icon for a job result.
 */
function statusIcon(status) {
  const icons = {
    done: '✅ Done',
    partial: '⚠️ Partial',
    timeout: '⏰ Timeout',
    error: '❌ Error',
    skipped_budget: '💰 Skipped (budget)',
  };
  return icons[status] || `❓ ${status}`;
}

/**
 * Generate the morning brief markdown report.
 */
function generateReport(runResult, defaults) {
  const { results, totalCost, duration } = runResult;
  const now = new Date();
  const runStart = new Date(now.getTime() - duration);
  const maxBudget = defaults.max_cost_per_run;

  const lines = [];

  // Header
  lines.push(`# ☀️ Morning Brief — ${formatDate(now)}`);
  lines.push('');
  lines.push(`**Run started:** ${formatTime(runStart)} · **Completed:** ${formatTime(now)} · **Duration:** ${formatDuration(duration)}`);
  lines.push(`**Total cost:** $${totalCost.toFixed(2)} of $${maxBudget.toFixed(2)} budget (${Math.round((totalCost / maxBudget) * 100)}%)`);
  lines.push('');

  // Summary table
  lines.push('## Summary');
  lines.push('');
  lines.push('| Job | Repo | Status | Files Changed | Tests | Cost |');
  lines.push('|-----|------|--------|---------------|-------|------|');

  for (const r of results) {
    const testSummary = formatTestSummary(r.postRunResults);
    lines.push(`| ${r.name} | ${r.repo} | ${statusIcon(r.status)} | ${r.filesChanged} files | ${testSummary} | $${r.cost.toFixed(2)} |`);
  }

  lines.push('');
  lines.push('---');

  // Per-job details
  for (const r of results) {
    lines.push('');
    lines.push(`## ${r.name}`);

    if (r.branch) {
      lines.push(`**Branch:** \`${r.branch}\``);
    }

    const jobDuration = formatDuration(r.duration);
    const budgetStr = `$${r.cost.toFixed(2)} of $${(r.max_cost_per_job || defaults.max_cost_per_job).toFixed(2)} budget`;
    lines.push(`**Duration:** ${jobDuration} · **Cost:** ${budgetStr} · **Tokens:** ${r.tokens.toLocaleString()}`);

    if (r.status === 'skipped_budget') {
      lines.push('');
      lines.push(`**Skipped:** ${r.error}`);
      lines.push('');
      lines.push('---');
      continue;
    }

    if (r.status === 'error' && !r.branch) {
      lines.push('');
      lines.push(`**Error:** ${r.error}`);
      lines.push('');
      lines.push('---');
      continue;
    }

    // What changed
    if (r.commitLog) {
      lines.push('');
      lines.push('### Commits');
      lines.push('```');
      lines.push(r.commitLog.trim());
      lines.push('```');
    }

    if (r.fileStat) {
      lines.push('');
      lines.push('### Files');
      lines.push('```');
      lines.push(r.fileStat.trim());
      lines.push('```');
    }

    // Post-run test results
    if (r.postRunResults.length > 0) {
      lines.push('');
      lines.push('### Post-run Results');
      for (const pr of r.postRunResults) {
        lines.push(`\n**\`${pr.command}\`** — exit code ${pr.exitCode}`);
        if (pr.stdout.trim()) {
          lines.push('```');
          lines.push(pr.stdout.trim());
          lines.push('```');
        }
        if (pr.stderr.trim() && pr.exitCode !== 0) {
          lines.push('```');
          lines.push(pr.stderr.trim());
          lines.push('```');
        }
      }
    }

    if (r.error) {
      lines.push('');
      lines.push(`### Notes`);
      lines.push(`> ${r.error}`);
    }

    // Review action
    lines.push('');
    lines.push('### Review action');
    if (r.branch) {
      lines.push(`→ \`git checkout ${r.branch}\``);
      lines.push(`→ \`git diff ${r.repo === r.name ? 'main' : ''} --stat\``);
    }
    if (r.status === 'error' || r.status === 'timeout') {
      lines.push(`→ Re-run: \`npx claudinum run ${r.name}\``);
    }

    lines.push('');
    lines.push('---');
  }

  // Cost summary
  lines.push('');
  lines.push('## Cost Summary');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|--------|-------|');
  lines.push(`| Total cost | $${totalCost.toFixed(2)} |`);
  lines.push(`| Run budget | $${maxBudget.toFixed(2)} |`);
  lines.push(`| Budget used | ${Math.round((totalCost / maxBudget) * 100)}% |`);

  const costResults = results.filter(r => r.cost > 0);
  if (costResults.length > 0) {
    const mostExpensive = costResults.reduce((a, b) => a.cost > b.cost ? a : b);
    lines.push(`| Most expensive job | ${mostExpensive.name} ($${mostExpensive.cost.toFixed(2)}) |`);
    const avgCost = totalCost / costResults.length;
    lines.push(`| Average cost per job | $${avgCost.toFixed(2)} |`);
  }

  // Cleanup instructions
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## Cleanup');
  lines.push('');
  lines.push('When you\'re done reviewing:');
  lines.push('```bash');
  for (const r of results) {
    if (r.branch && r.status === 'done') {
      lines.push(`# Merge if good: git merge ${r.branch}`);
    }
  }
  lines.push('');
  lines.push('# Clean up everything');
  lines.push('npx claudinum clean');
  lines.push('```');

  return lines.join('\n');
}

/**
 * Extract a short test summary from post-run results.
 */
function formatTestSummary(postRunResults) {
  if (!postRunResults || postRunResults.length === 0) return '—';

  for (const pr of postRunResults) {
    // Try to extract test counts from common test runners
    const output = pr.stdout + pr.stderr;

    // Jest/Vitest pattern: "Tests: X passed, Y failed, Z total"
    const jestMatch = output.match(/Tests:\s+(\d+)\s+passed(?:,\s+(\d+)\s+failed)?/);
    if (jestMatch) {
      const passed = jestMatch[1];
      const failed = jestMatch[2] || '0';
      return `${passed} pass, ${failed} fail`;
    }

    // Mocha/generic pattern: "N passing" and "N failing"
    const passingMatch = output.match(/(\d+)\s+passing/);
    const failingMatch = output.match(/(\d+)\s+failing/);
    if (passingMatch) {
      const passed = passingMatch[1];
      const failed = failingMatch ? failingMatch[1] : '0';
      return `${passed} pass, ${failed} fail`;
    }
  }

  // Fallback: show exit code
  const firstResult = postRunResults[0];
  return firstResult.exitCode === 0 ? '✅ pass' : '❌ fail';
}

/**
 * Write the report to disk.
 */
function writeReport(report, reportDir) {
  const dir = expandHome(reportDir);
  fs.mkdirSync(dir, { recursive: true });

  const date = new Date();
  const dateStr = date.toISOString().slice(0, 10).replace(/-/g, '');
  const filename = `morning-brief-${dateStr}.md`;
  const filepath = path.join(dir, filename);

  fs.writeFileSync(filepath, report, 'utf8');
  return filepath;
}

module.exports = {
  generateReport,
  writeReport,
  formatDuration,
  formatTestSummary,
};
