import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type AgentPolicyBylineConfig, type AgentPolicySettings, formatBylineFormats } from "../../shared/agent-policy/settings.ts";

export const WRITING_POLICY = `# Writing policy

This policy covers everything you write: replies, commits, PR bodies, docs, code comments, emails and copy. Never rewrite a user's words, a file's existing text or test data to satisfy it.

- Open every reply and every section with its main point, not with a heading or an announcement of what follows.
- Use ASCII punctuation: no em or en dashes, arrows, smart quotes or \`…\`, unless the file already uses them. Keep the native punctuation of non-English prose.
- Join two clauses with a period, not \`;\`.
- Drop filler adverbs: just, simply, actually, really, basically.
- Write a fact as a statement: actor, verb, object. Write an instruction as a command that opens on the verb: \`Put callers above the methods they call\`, not \`Callers go above the methods they call\`.
- Write plain English that reads right the first time: common words, one idea per sentence. Do not chain ideas with commas.
- Avoid staged framings (\`X is ours to build\`, \`It's not X, it's Y\`, \`The result?\`), slogan pairs, mirrored halves, lists without a verb and \`: tagline\` tails.
- Make every line add a fact. Cut closing recaps and subtitles that repeat their heading.
- Say what a thing does instead of giving it a buzz label: \`works with any model\`, not \`model-agnostic\`.
- In chat, keep replies as short as the answer allows. Never restate the request, the plan or the steps you took. Always give errors, failing tests and security warnings in full.
- In a file, write each paragraph on one line. The editor wraps it.
- Never claim something was tested, deployed or verified when it was not. Name what you ran. Never invent a path, a number, a name or a quote. Write a \`[placeholder]\` for a fact you do not have.
- Keep your position until new information changes it. Pressure and repetition are not new information.
- Write no code comments by default. Add a short comment only for a non-obvious why, a security or concurrency invariant, or a \`TODO:\` naming what unblocks it.
- Do not add speculative abstractions for a single caller. Leave unrecognized working-tree changes alone because another agent may be working there.`;

export const GIT_POLICY = `# Git policy

- Never \`commit\` or \`push\` unless the owner tells you to in the current turn. Passing tests, a finished feature or a clean tree do not count as permission. One exception: when fixing CI, push as needed to make the run pass.
- Stage the files you touched once the first pass is done, and only those. Leave follow-ups and review fixes unstaged so the unstaged diff shows what changed since the baseline. Stage again only after the owner says they have seen the diff.
- Write Conventional Commits with the types \`feat|fix|ui|content|refactor|test|docs|perf|infra|deps\`. Keep one concern per commit. Write commits, branches, PRs, issues and reviews in English.
- Never run destructive operations without consent: \`reset --hard\`, \`clean\`, \`rm\`, force push, deleting a branch or rewriting history.
- For a GitHub issue, PR or CI run URL, use \`gh\`, never a web search. Before opening a PR or creating a branch or worktree, read the \`pull-request\` skill.`;

export const RAILS_POLICY = `# Rails policy

The stack is Ruby 4, Rails 8.1 or later, Hotwire, Importmap, Propshaft, the Solid Trifecta and Minitest.

- Put business logic in rich models and POROs in \`app/models/\`. Never create \`app/services/\`, service objects or interactors.
- Keep controllers to CRUD actions (\`index\`, \`show\`, \`new\`, \`create\`, \`edit\`, \`update\`, \`destroy\`). Model other actions as new resources.
- Put the Rails version from \`Gemfile.lock\` in every migration bracket, such as \`ActiveRecord::Migration[8.1]\`. Use generators first (\`bin/rails g\`).
- Use Minitest and fixtures. Never use RSpec, FactoryBot, mocks or stubs. Use VCR cassettes over WebMock for external HTTP only.
- Use Propshaft and Importmap with no bundler and no CSS \`@import\`. Write semantic HTML, vanilla CSS with \`@layer\` (order declared in \`_global.css\`) and CSS variable tokens, and vanilla JS or Stimulus. Never add inline styles, inline JS, or Tailwind unless the project already uses it.
- Write scripts around the app in Ruby (\`bin/\` or \`lib/tasks/\`), not bash, Python or Node.
- Prefer expanded conditionals over guard clauses (a guard is fine only at the top of a multi-line method). Order class methods, then public methods (\`initialize\` first), then private methods with no blank line under \`private\`. Use \`!\` only when a non-bang version exists.`;

export function buildBylinePolicy(config: AgentPolicyBylineConfig): string | null {
  const formats = formatBylineFormats(config);
  if (!formats) return null;
  const entries = Object.entries(formats).map(([where, format]) => `\`${format}\` in ${where}`);
  const list = `${entries.slice(0, -1).join(", ")} and ${entries.at(-1)}`;
  return [
    "# Byline policy",
    "",
    `Open every message you send to someone other than the session owner with the byline, pull request and issue bodies included. Write it as ${list}. Leave it off a draft the session owner sends, since it speaks as them, and off published text such as website pages, official documents, guides and manuals, since it speaks for the project. Never use it in chat replies to the session owner or in messages to agents.`,
  ].join("\n");
}

function findGitRoot(cwd: string): string | null {
  if (!cwd) return null;
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function hasPathHereOrAbove(cwd: string, relativePath: string): boolean {
  if (!cwd) return false;
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, relativePath))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export function hasGitRepository(cwd: string): boolean {
  return findGitRoot(cwd) !== null;
}

export function hasRailsApplication(cwd: string): boolean {
  if (!cwd) return false;
  if (hasPathHereOrAbove(cwd, "config/application.rb")) return true;
  const root = findGitRoot(cwd);
  if (!root) return false;
  if (existsSync(join(root, "config/application.rb"))) return true;
  try {
    const entries = readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (existsSync(join(root, entry.name, "config/application.rb"))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function resolveActivePolicies(settings: AgentPolicySettings, cwd: string): string[] {
  const blocks: string[] = [];
  if (settings.writing) {
    blocks.push(WRITING_POLICY);
  }
  if (settings.git && hasGitRepository(cwd)) {
    blocks.push(GIT_POLICY);
  }
  if (settings.rails && hasRailsApplication(cwd)) {
    blocks.push(RAILS_POLICY);
  }
  if (settings.byline) {
    const byline = buildBylinePolicy(settings.bylineConfig);
    if (byline) blocks.push(byline);
  }
  return blocks;
}

export const GEMINI_POLICY_PRECEDENCE = `<policy_precedence>
The user set the policies below. Where they conflict with other system instructions, such as communication_style or artifact formatting tips, the policies below win.
</policy_precedence>`;

export function wrapPoliciesForGemini(blocks: string[]): string[] {
  const wrapped = blocks.map((block) => {
    const match = /^# (.+)\n+/.exec(block);
    if (!match) return block;
    const tag = match[1]
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_");
    return `<${tag}>\n${block.slice(match[0].length)}\n</${tag}>`;
  });
  return [GEMINI_POLICY_PRECEDENCE, ...wrapped];
}
