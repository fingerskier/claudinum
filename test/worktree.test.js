'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { branchName, worktreeDir, writeGitHook } = require('../src/worktree');

describe('branchName', () => {
  it('generates correct branch name format', () => {
    const date = new Date('2026-03-02');
    const result = branchName('my-job', date);
    assert.strictEqual(result, 'overnight/my-job-20260302');
  });

  it('uses current date when none provided', () => {
    const result = branchName('test-job');
    assert.ok(result.startsWith('overnight/test-job-'));
    assert.ok(result.length > 'overnight/test-job-'.length);
  });
});

describe('worktreeDir', () => {
  it('generates correct worktree directory path', () => {
    const date = new Date('2026-03-02');
    const result = worktreeDir('/tmp/claudinum', 'my-job', date);
    assert.strictEqual(result, '/tmp/claudinum/my-job-20260302');
  });
});

describe('writeGitHook', () => {
  it('creates .claude/settings.json with Bash hook', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'claudinum-hook-'));

    writeGitHook(tmpDir);

    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    assert.ok(fs.existsSync(settingsPath));

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.ok(settings.hooks);
    assert.ok(settings.hooks.preToolUse);
    assert.strictEqual(settings.hooks.preToolUse[0].matcher, 'Bash');
    assert.ok(settings.hooks.preToolUse[0].hook.command.includes('git'));

    fs.rmSync(tmpDir, { recursive: true });
  });
});
