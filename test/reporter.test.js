'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { generateReport, formatDuration, formatTestSummary } = require('../src/reporter');

describe('formatDuration', () => {
  it('formats seconds', () => {
    assert.strictEqual(formatDuration(5000), '5s');
    assert.strictEqual(formatDuration(45000), '45s');
  });

  it('formats minutes', () => {
    assert.strictEqual(formatDuration(120000), '2m');
    assert.strictEqual(formatDuration(300000), '5m');
  });

  it('formats hours and minutes', () => {
    assert.strictEqual(formatDuration(3600000), '1h 0m');
    assert.strictEqual(formatDuration(5400000), '1h 30m');
    assert.strictEqual(formatDuration(13620000), '3h 47m');
  });
});

describe('formatTestSummary', () => {
  it('returns dash for no results', () => {
    assert.strictEqual(formatTestSummary([]), '—');
    assert.strictEqual(formatTestSummary(null), '—');
  });

  it('extracts Jest test counts', () => {
    const result = formatTestSummary([{
      command: 'npm test',
      exitCode: 0,
      stdout: 'Tests: 47 passed, 0 failed\nTest Suites: 12 passed',
      stderr: '',
    }]);
    assert.strictEqual(result, '47 pass, 0 fail');
  });

  it('falls back to exit code', () => {
    const result = formatTestSummary([{
      command: 'npm test',
      exitCode: 0,
      stdout: 'all good',
      stderr: '',
    }]);
    assert.strictEqual(result, '✅ pass');
  });

  it('shows fail for non-zero exit', () => {
    const result = formatTestSummary([{
      command: 'npm test',
      exitCode: 1,
      stdout: 'something broke',
      stderr: '',
    }]);
    assert.strictEqual(result, '❌ fail');
  });
});

describe('generateReport', () => {
  it('generates a complete morning brief', () => {
    const runResult = {
      results: [
        {
          name: 'test-job',
          repo: 'myrepo',
          status: 'done',
          branch: 'overnight/test-job-20260302',
          worktreePath: '/tmp/claudinum/test-job-20260302',
          filesChanged: 5,
          fileStat: ' src/foo.js | 10 +++\n src/bar.js | 5 ++',
          diff: 'diff content...',
          commitLog: 'abc1234 Add foo\ndef5678 Update bar',
          postRunResults: [],
          cost: 1.50,
          tokens: 12000,
          duration: 300000,
          error: null,
          budgetExceeded: false,
          max_cost_per_job: 2.00,
        },
        {
          name: 'failed-job',
          repo: 'myrepo',
          status: 'error',
          branch: null,
          worktreePath: null,
          filesChanged: 0,
          fileStat: '',
          diff: '',
          commitLog: '',
          postRunResults: [],
          cost: 0,
          tokens: 0,
          duration: 1000,
          error: 'Failed to create worktree',
          budgetExceeded: false,
          max_cost_per_job: 2.00,
        },
      ],
      totalCost: 1.50,
      duration: 301000,
    };

    const defaults = {
      max_cost_per_run: 15.00,
      max_cost_per_job: 2.00,
    };

    const report = generateReport(runResult, defaults);

    assert.ok(report.includes('Morning Brief'));
    assert.ok(report.includes('test-job'));
    assert.ok(report.includes('failed-job'));
    assert.ok(report.includes('$1.50'));
    assert.ok(report.includes('Cost Summary'));
    assert.ok(report.includes('overnight/test-job-20260302'));
    assert.ok(report.includes('Add foo'));
    assert.ok(report.includes('src/foo.js'));
    assert.ok(report.includes('Failed to create worktree'));
    assert.ok(report.includes('Cleanup'));
  });

  it('handles skipped budget jobs', () => {
    const runResult = {
      results: [{
        name: 'skipped-job',
        repo: 'myrepo',
        status: 'skipped_budget',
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
        error: 'Run budget exhausted',
        budgetExceeded: false,
        max_cost_per_job: 2.00,
      }],
      totalCost: 0,
      duration: 100,
    };

    const report = generateReport(runResult, { max_cost_per_run: 15.00, max_cost_per_job: 2.00 });
    assert.ok(report.includes('Skipped'));
    assert.ok(report.includes('budget'));
  });
});
