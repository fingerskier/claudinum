'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

// Built-in Bash scope pseudo-tools.
// Each key is a pseudo-tool name usable in allowed_tools.
// Values are arrays of regex patterns — a Bash command is allowed if it matches any pattern.
const BUILTIN_BASH_SCOPES = {
  Git: [
    '^git\\s+(add|commit|status|diff|log)\\b',
  ],
  Flutter: [
    '^flutter\\s+(test|analyze|build|pub|clean|doctor)\\b',
    '^dart\\s+(analyze|format|fix)\\b',
  ],
};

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
    - Git       # scoped Bash: git add, commit, status, diff, log
    # - Flutter  # scoped Bash: flutter test/analyze/build/pub/clean/doctor, dart analyze/format/fix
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

# Custom Bash scopes (pseudo-tools that restrict Bash to matching commands).
# Built-in scopes: Git, Flutter. Add your own or override built-ins here.
# bash_scopes:
#   Node:
#     - "^(npm|npx|node)\\\\s+"
#   Python:
#     - "^(python3?|pip3?|pytest)\\\\s+"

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

  // Merge bash scopes: built-ins + user overrides
  const bashScopes = { ...BUILTIN_BASH_SCOPES, ...(config.bash_scopes || {}) };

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

    // Known native tools that are not bash scopes
    const NATIVE_TOOLS = new Set([
      'Edit', 'Write', 'Read', 'Glob', 'Grep', 'LS', 'Bash', 'Agent',
      'TodoRead', 'TodoWrite', 'WebFetch', 'WebSearch',
    ]);

    // Warn about unknown scope references
    for (const tool of allowedTools) {
      if (!tool.startsWith('mcp__') && !NATIVE_TOOLS.has(tool) && !bashScopes[tool]) {
        warnings.push(`Job '${job.name}': '${tool}' is not a native tool, MCP tool, or defined bash scope`);
      }
    }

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
    bashScopes,
    warnings,
    errors,
  };
}

/**
 * Resolve the effective allowed tools for a job.
 * Translates bash scope pseudo-tools (Git, Flutter, etc.) into 'Bash' with hook enforcement.
 * Returns { tools: string[], activeScopes: string[] }
 */
function resolveTools(allowedTools, bashScopes = BUILTIN_BASH_SCOPES) {
  const hasExplicitBash = allowedTools.includes('Bash');
  const scopeNames = Object.keys(bashScopes);

  // Find which scope pseudo-tools are in the allowed list
  const activeScopes = allowedTools.filter(t => scopeNames.includes(t));

  // Filter out scope pseudo-tools, keep everything else
  let tools = allowedTools.filter(t => !scopeNames.includes(t));

  // If any scope is active but Bash isn't explicitly listed, add Bash
  if (activeScopes.length > 0 && !hasExplicitBash) {
    tools.push('Bash');
  }

  // If Bash is explicit, no scoping needed — full access
  if (hasExplicitBash) {
    return { tools, activeScopes: [] };
  }

  return { tools, activeScopes };
}

module.exports = {
  BUILTIN_BASH_SCOPES,
  DEFAULTS,
  CONFIG_TEMPLATE,
  loadConfig,
  validateConfig,
  resolveTools,
  classifyMcpTool,
  expandHome,
};
