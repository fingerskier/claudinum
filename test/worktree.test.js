'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { branchName, worktreeDir, writeBashScopeHook } = require('../src/worktree');
const { BUILTIN_BASH_SCOPES } = require('../src/config');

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

describe('writeBashScopeHook', () => {
  it('creates .claude/settings.json with Bash hook for single scope', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'claudinum-hook-'));

    writeBashScopeHook(tmpDir, ['Git'], BUILTIN_BASH_SCOPES);

    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    assert.ok(fs.existsSync(settingsPath));

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.ok(settings.hooks);
    assert.ok(settings.hooks.preToolUse);
    assert.strictEqual(settings.hooks.preToolUse[0].matcher, 'Bash');
    assert.ok(settings.hooks.preToolUse[0].hook.command.includes('git'));

    fs.rmSync(tmpDir, { recursive: true });
  });

  it('combines patterns from multiple scopes', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'claudinum-hook-'));

    writeBashScopeHook(tmpDir, ['Git', 'Flutter'], BUILTIN_BASH_SCOPES);

    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const command = settings.hooks.preToolUse[0].hook.command;

    // Should include both git and flutter patterns
    assert.ok(command.includes('git'), 'hook should include git pattern');
    assert.ok(command.includes('flutter'), 'hook should include flutter pattern');
    assert.ok(command.includes('dart'), 'hook should include dart pattern');

    fs.rmSync(tmpDir, { recursive: true });
  });

  it('lists active scopes in block reason', () => {
    const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'claudinum-hook-'));

    writeBashScopeHook(tmpDir, ['Git', 'Flutter'], BUILTIN_BASH_SCOPES);

    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const command = settings.hooks.preToolUse[0].hook.command;

    assert.ok(command.includes('Git, Flutter'), 'block reason should list active scopes');

    fs.rmSync(tmpDir, { recursive: true });
  });
});
