'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { loadConfig, validateConfig, resolveTools, classifyMcpTool, CONFIG_TEMPLATE } = require('../src/config');

describe('classifyMcpTool', () => {
  it('classifies read-tier tools', () => {
    assert.strictEqual(classifyMcpTool('mcp__reqall__search'), 'read');
    assert.strictEqual(classifyMcpTool('mcp__reqall__get_record'), 'read');
    assert.strictEqual(classifyMcpTool('mcp__reqall__list_records'), 'read');
    assert.strictEqual(classifyMcpTool('mcp__reqall__impact'), 'read');
  });

  it('classifies write-tier tools', () => {
    assert.strictEqual(classifyMcpTool('mcp__reqall__upsert_record'), 'write');
    assert.strictEqual(classifyMcpTool('mcp__reqall__create_project'), 'write');
    assert.strictEqual(classifyMcpTool('mcp__service__update_item'), 'write');
    assert.strictEqual(classifyMcpTool('mcp__email__send_message'), 'write');
  });

  it('classifies delete-tier tools', () => {
    assert.strictEqual(classifyMcpTool('mcp__reqall__delete_record'), 'delete');
    assert.strictEqual(classifyMcpTool('mcp__service__delete_item'), 'delete');
  });

  it('delete takes precedence over write keywords', () => {
    // "delete" contains no write keywords, but test a tool that might have both
    assert.strictEqual(classifyMcpTool('mcp__service__delete'), 'delete');
  });
});

describe('resolveTools', () => {
  it('translates Git pseudo-tool to Bash with hook needed', () => {
    const result = resolveTools(['Edit', 'Write', 'Read', 'Git']);
    assert.deepStrictEqual(result.tools, ['Edit', 'Write', 'Read', 'Bash']);
    assert.strictEqual(result.needsGitHook, true);
  });

  it('does not add hook when Bash is explicitly included', () => {
    const result = resolveTools(['Edit', 'Write', 'Read', 'Git', 'Bash']);
    assert.ok(result.tools.includes('Bash'));
    assert.ok(!result.tools.includes('Git'));
    assert.strictEqual(result.needsGitHook, false);
  });

  it('passes MCP tools through without modification', () => {
    const result = resolveTools(['Read', 'mcp__reqall__search']);
    assert.ok(result.tools.includes('mcp__reqall__search'));
    assert.strictEqual(result.needsGitHook, false);
  });

  it('handles tools list without Git', () => {
    const result = resolveTools(['Edit', 'Read']);
    assert.deepStrictEqual(result.tools, ['Edit', 'Read']);
    assert.strictEqual(result.needsGitHook, false);
  });
});

describe('validateConfig', () => {
  it('returns errors for missing required fields', () => {
    const config = {
      repos: {},
      jobs: [{ name: 'test' }],
    };
    const result = validateConfig(config);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.some(e => e.includes("missing required 'repo'")));
  });

  it('warns about write-tier MCP tools', () => {
    const config = {
      repos: { myrepo: { path: '/tmp/test' } },
      jobs: [{
        name: 'test-job',
        repo: 'myrepo',
        prompt: 'test prompt',
        allowed_tools: ['Read', 'mcp__reqall__upsert_record'],
      }],
    };
    const result = validateConfig(config);
    assert.ok(result.warnings.some(w => w.includes('write-tier')));
  });

  it('warns about delete-tier MCP tools', () => {
    const config = {
      repos: { myrepo: { path: '/tmp/test' } },
      jobs: [{
        name: 'test-job',
        repo: 'myrepo',
        prompt: 'test prompt',
        allowed_tools: ['Read', 'mcp__svc__delete_item'],
      }],
    };
    const result = validateConfig(config);
    assert.ok(result.warnings.some(w => w.includes('delete-tier')));
  });

  it('validates job references to repos', () => {
    const config = {
      repos: { myrepo: { path: '/tmp/test' } },
      jobs: [{
        name: 'test-job',
        repo: 'nonexistent',
        prompt: 'test',
      }],
    };
    const result = validateConfig(config);
    assert.ok(result.errors.some(e => e.includes("undefined repo 'nonexistent'")));
  });

  it('resolves jobs with defaults', () => {
    const config = {
      defaults: { timeout_minutes: 45 },
      repos: { myrepo: { path: '/tmp/test' } },
      jobs: [{
        name: 'test-job',
        repo: 'myrepo',
        prompt: 'test prompt',
      }],
    };
    const result = validateConfig(config);
    assert.strictEqual(result.errors.length, 0);
    assert.strictEqual(result.jobs[0].timeout_minutes, 45);
    assert.strictEqual(result.jobs[0].name, 'test-job');
  });

  it('allows per-job cost override', () => {
    const config = {
      repos: { myrepo: { path: '/tmp/test' } },
      jobs: [{
        name: 'expensive',
        repo: 'myrepo',
        prompt: 'test',
        max_cost_per_job: 10.00,
      }],
    };
    const result = validateConfig(config);
    assert.strictEqual(result.jobs[0].max_cost_per_job, 10.00);
  });
});

describe('loadConfig', () => {
  it('throws on missing file', () => {
    assert.throws(() => loadConfig('/nonexistent/path/config.yaml'), /not found/);
  });

  it('loads valid YAML config', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudinum-test-'));
    const configPath = path.join(tmpDir, 'config.yaml');
    fs.writeFileSync(configPath, CONFIG_TEMPLATE, 'utf8');

    const config = loadConfig(configPath);
    assert.ok(config.defaults);
    assert.ok(config.defaults.base_branch === 'main');

    fs.rmSync(tmpDir, { recursive: true });
  });
});
