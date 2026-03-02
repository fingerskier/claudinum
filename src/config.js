'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const DEFAULTS = {
  base_branch: 'main',
  allowed_tools: [
    'Edit', 'Write', 'Read', 'Glob', 'Grep', 'LS', 'Git',
    'mcp__reqall__search', 'mcp__reqall__get_record',
    'mcp__reqall__list_records', 'mcp__reqall__list_projects',
    'mcp__reqall__list_links', 'mcp__reqall__impact',
  ],
  max_parallel: 3,
  timeout_minutes: 30,
  worktree_root: '/tmp/claudinum',
  report_dir: '~/morning-briefs',
  model: 'claude-sonnet-4-5-20250929',
  on_failure: 'continue',
  max_cost_per_job: 2.00,
  max_cost_per_run: 15.00,
};

const CONFIG_TEMPLATE = `# claudinum.config.yaml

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
  model: claude-sonnet-4-5-20250929
  on_failure: continue        # continue | abort
  max_cost_per_job: 2.00      # USD per job (default)
  max_cost_per_run: 15.00     # USD per run (all jobs combined)

repos:
  # my-project:
  #   path: ~/projects/my-project
  #   base_branch: develop     # optional override

jobs: []
  # - name: example-job
  #   repo: my-project
  #   prompt: |
  #     Describe what Claude should do in this job.
  #   # allowed_tools:         # optional, overrides defaults
  #   # timeout_minutes: 45    # optional, overrides defaults
  #   # max_cost_per_job: 4.00 # optional, overrides defaults
  #   # post_run:              # optional shell commands after Claude finishes
  #   #   - npm test
`;

// MCP tool safety tier classification
const MCP_WRITE_KEYWORDS = ['upsert', 'create', 'update', 'write', 'push', 'send'];
const MCP_DELETE_KEYWORDS = ['delete'];

function classifyMcpTool(toolName) {
  const lower = toolName.toLowerCase();
  if (MCP_DELETE_KEYWORDS.some(kw => lower.includes(kw))) return 'delete';
  if (MCP_WRITE_KEYWORDS.some(kw => lower.includes(kw))) return 'write';
  return 'read';
}

function expandHome(filepath) {
  if (filepath.startsWith('~/') || filepath === '~') {
    return path.join(process.env.HOME || process.env.USERPROFILE || '', filepath.slice(1));
  }
  return filepath;
}

function loadConfig(configPath) {
  const resolvedPath = path.resolve(configPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Config file not found: ${resolvedPath}`);
  }

  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const config = yaml.load(raw);

  if (!config || typeof config !== 'object') {
    throw new Error('Config file is empty or invalid YAML');
  }

  return config;
}

function validateConfig(config) {
  const warnings = [];
  const errors = [];

  // Merge defaults
  const defaults = { ...DEFAULTS, ...(config.defaults || {}) };

  // Validate repos
  const repos = config.repos || {};
  for (const [name, repo] of Object.entries(repos)) {
    if (!repo.path) {
      errors.push(`Repo '${name}' is missing required 'path' field`);
    }
  }

  // Validate jobs
  const jobs = config.jobs || [];
  if (!Array.isArray(jobs)) {
    errors.push("'jobs' must be an array");
    return { defaults, repos, jobs: [], warnings, errors };
  }

  const resolvedJobs = jobs.map((job, i) => {
    if (!job.name) errors.push(`Job at index ${i} is missing required 'name' field`);
    if (!job.repo) errors.push(`Job '${job.name || i}' is missing required 'repo' field`);
    if (!job.prompt && !job.prompt_file) {
      errors.push(`Job '${job.name || i}' must have either 'prompt' or 'prompt_file'`);
    }

    if (job.repo && !repos[job.repo]) {
      errors.push(`Job '${job.name || i}' references undefined repo '${job.repo}'`);
    }

    const allowedTools = job.allowed_tools || defaults.allowed_tools;

    // Classify MCP tools and warn about write/delete tiers
    for (const tool of allowedTools) {
      if (tool.startsWith('mcp__')) {
        const tier = classifyMcpTool(tool);
        if (tier === 'delete') {
          warnings.push(`Job '${job.name}': MCP tool '${tool}' is delete-tier — operations cannot be undone via git branch deletion`);
        } else if (tier === 'write') {
          warnings.push(`Job '${job.name}': MCP tool '${tool}' is write-tier — modifies external state outside git`);
        }
      }
    }

    return {
      name: job.name,
      repo: job.repo,
      prompt: job.prompt || null,
      prompt_file: job.prompt_file || null,
      allowed_tools: allowedTools,
      timeout_minutes: job.timeout_minutes || defaults.timeout_minutes,
      max_cost_per_job: job.max_cost_per_job ?? defaults.max_cost_per_job,
      model: job.model || defaults.model,
      post_run: job.post_run || [],
    };
  });

  return {
    defaults,
    repos,
    jobs: resolvedJobs,
    warnings,
    errors,
  };
}

/**
 * Resolve the effective allowed tools for a job.
 * Translates the 'Git' pseudo-tool into 'Bash' (with hook enforcement).
 * Returns { tools: string[], needsGitHook: boolean }
 */
function resolveTools(allowedTools) {
  const hasExplicitBash = allowedTools.includes('Bash');
  const hasGit = allowedTools.includes('Git');

  // Filter out the pseudo-tool 'Git', keep everything else
  let tools = allowedTools.filter(t => t !== 'Git');

  // If Git is requested but Bash isn't already there, add Bash for git operations
  if (hasGit && !hasExplicitBash) {
    tools.push('Bash');
  }

  // Need the git hook only if Git was requested without explicit Bash
  const needsGitHook = hasGit && !hasExplicitBash;

  return { tools, needsGitHook };
}

module.exports = {
  DEFAULTS,
  CONFIG_TEMPLATE,
  loadConfig,
  validateConfig,
  resolveTools,
  classifyMcpTool,
  expandHome,
};
