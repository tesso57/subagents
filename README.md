# Pi Subagents

Delegate work from a parent Pi session to child agents defined in Markdown in your repository. The parent can wait, run a child in the background, answer its questions, or send follow-up instructions.

## Requirements

- Supports Pi 1.x starting with 1.5 and has been tested with Pi 1.5.0. Pi's Git installer does not enforce this version requirement.
- Configure a model and authenticate its provider in Pi. Check with `/login` and `/model`.
- Put agent definitions in the target Git repository. Launching a child requires project trust in Pi.
- Development and CI use Node.js 26.13.0 LTS from `.nvmrc`. Supported versions include Node.js 22.x from 22.19 and Node.js 24.11 or later.

## Installation

Once the repository is published on GitHub, install it in Pi with the following command.

```sh
pi install git:github.com/tesso57/subagents
```

For a local clone, install dependencies in the checkout and register its path with Pi.

```sh
cd /path/to/subagents
npm ci
pi install /path/to/subagents
```

To try it without changing settings, run `npm ci` in the checkout, switch to the target repository, and pass `-e`.

```sh
cd /path/to/project
pi -e /path/to/subagents
```

## Define an agent

Create `.pi/agents/reviewer.md` in the target Git repository.

```markdown
---
name: reviewer
description: Review code
---
Investigate problems and report findings and supporting evidence to the parent.
```

Match `name` to the filename stem. Set `model` to `provider/model` or a unique model ID. List tool names in `tools` as a YAML array or a comma-separated string. The body supplies additional system instructions for the child. The child starts with no parent conversation history. It inherits the parent's system prompt, additional instructions, and any loaded context files such as `AGENTS.md` unless context-file loading was disabled.

The child also inherits changes to the context-file list made by the parent's `before_agent_start` hook, checked against what the parent actually received. For worktrees, the extension compares file contents and maps paths to corresponding files. Non-file URIs such as `synthetic://` keep their display names.

Changes to the model-visible skill list in the same hook are inherited as well. Pi registers `/skill:` commands separately, so adding to the runtime list alone does not register a command. In worktree mode, the extension checks skill paths and contents. When startup visibility is unavailable, such as for skills added later through `resources_discover`, the extension cannot verify that static visibility matches. It checks runtime visibility separately.

The extension rejects child startup if it detects that an extension replaced the parent's entire system prompt at runtime and cannot safely isolate it for the child. A later `context_with_system` handler can add, remove, or replace system messages beyond this check. Those changes may not reach the child.

Before each child model request, the extension verifies inherited instructions and aborts if a child-side extension removed or changed them. Later handlers that modify provider-specific request data fall outside this check.

Custom system prompt sections added by the parent's `before_agent_start` pass through verbatim. Absolute paths in their text still point to the parent repository in worktree mode. Overridden built-in Pi sections such as `tools` or `cwd` prevent startup because the extension cannot safely inherit them.

Choose `tools` from those active in the parent. Omitting the field inherits the active parent tools. Children also receive `contact_parent` for questions.

## Agent definitions inside skills

The `agent` parameter of `subagent_start` accepts a name or a Markdown path in the target repository. A skill and its agents can be organized as follows.

```text
.pi/skills/factory/
├── SKILL.md
└── agents/
    ├── plan.md
    ├── implementer.md
    └── review.md
```

Use the same frontmatter as in `.pi/agents` and match `name` to the filename stem. For example, put these instructions in `SKILL.md`.

```markdown
---
name: factory
description: Delegate planning to the plan agent
---
Use subagent_start with agent set to the absolute path of
agents/plan.md relative to this SKILL.md.
Set mode to wait and workspace to shared.
Include the objective and necessary context in task.
```

Specify a repository-relative path such as `.pi/skills/factory/agents/plan.md` or an absolute path inside the repository. The bare name `plan` still reads `.pi/agents/plan.md`. A path selects exactly that file when multiple definitions share a name. Symlinks that traverse outside the repository are rejected. Project trust is required.

`shared` reads the specified file at launch. `worktree` verifies that the definition matches the committed base, then verifies its counterpart in the new worktree. Other files referenced by the definition may differ. Include necessary context in the task because the child does not receive the parent's conversation history. Agent definitions in skills outside the repository cannot be selected directly.

## Usage

In Pi, ask “Use `reviewer` to review my changes.” The parent calls `subagent_start` with `mode` set to `background` or `wait` and `workspace` set to `shared` or `worktree`. Skills and prompts can give the same instructions.

For example, place this skill in `.pi/skills/review-changes/SKILL.md` to invoke the reviewer with `/skill:review-changes`.

```markdown
---
name: review-changes
description: Ask the reviewer agent to review changes
---
Call subagent_start with agent set to reviewer, mode to wait, and workspace to shared.
Ask the child to review the target specified by the user and respond to any questions it raises.
When the child finishes, inspect the result and report back to the user.
```

If installed with `pi install`, start Pi in the target repository containing your agent definitions and skills. For a temporary session, use `pi -e /path/to/subagents` as described above.

```sh
cd /path/to/project
pi
```

In Pi, enter `/skill:review-changes Review the current changes`. If you added or edited the skill after Pi started, run `/reload` first. The skill instructs the parent, which calls `subagent_start` to launch the child.

| Tool | Purpose |
|---|---|
| `subagent_start` | Start a child |
| `subagent_wait` | Wait for a child to finish, report a delayed stop, or contact the parent |
| `subagent_status` | Inspect a child's state and worktree |
| `subagent_steer` | Send follow-up instructions to a running or waiting child |
| `subagent_reply` | Reply to a child's question |
| `subagent_result` | Retrieve long results in pages |
| `subagent_stop` | Request that a child stop |

`offset` and `next` in `subagent_result` are UTF-16 positions. Use the returned `next` for the next request. Surrogate pairs stay together even with `limit: 1`.

The parent session receives notifications when a child asks a question or finishes. After a stop request, a child that holds an execution slot stays in `stopping` and keeps the slot until execution and session cleanup finish or fail. A queued child moves directly to `stopped`.

If work continues more than 11 seconds after a stop request, `subagent_status` reports `stopDelayed: true`. In `subagent_wait`, `stopDelayed` is an array of `{id, seq}` pairs for the requested children. Pass the returned `cursor` to continue waiting. A delay can appear on multiple pages until the cursor reaches its event number. During parent shutdown, if every remaining child is overdue by 11 seconds, the extension reports their IDs in an error.

The terminal event records unconsumed follow-up instructions. If submission races with shutdown, the tool reports that delivery could not be confirmed. Results include the created worktree path and branch. Worktree changes require manual merging and cleanup. Concurrent edits to the same file in `shared` mode can conflict.

For failed or stopped children, the result contains the last observed partial output. It may be incomplete.

If the Git worktree creation command fails but a new registration is found with the expected path, branch, and base, the result includes `creation: "unverified"`. Inspect the worktree because the extension could not confirm which operation created it. Killing the process during creation can leave a `.claim` file with the same ID in the shared Git directory.

## Configuration

Set the concurrency limit in `.pi/subagents.json` in the repository. The default is 4.

```json
{
  "maxConcurrent": 4
}
```

Worktree startup rejects uncommitted changes to repository Pi settings, agent definitions, skills, or context files. It also rejects discovered skill symlinks that point outside the worktree or resolve to different content from the parent. The extension compares project-configured extensions and statically resolvable imports and requires. Dynamic imports or requires with unknown targets prevent startup. Changes between Pi loading an extension and snapshot capture, transitive dependencies of external packages, and arbitrary runtime file reads fall outside the comparison. A worktree is not a security sandbox. The child can access parent files and the network within its permissions. Other uncommitted changes are excluded from the worktree base and reported in a startup warning.

With MCP, changes to `mcp.json` or extension settings in `settings.json` after the parent starts prevent child startup. Run `/reload` in the parent and retry. The extension does not compare expanded environment variables or commands, MCP server executables, or their dependencies. A worktree child may start a server with different contents from the parent's working tree.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run check:package
```

Module tests live beside the implementation under `subagents/`. Extension-wide and package tests live under `integration/`.

Tests use the Pi SDK and mock models. They do not cover live providers or every OS and extension combination. Extensions specified with CLI `-e` or `--extension` are loaded in the child. SDK-host extensions added dynamically without tools, and other dynamically registered parent state, may not be inherited. On macOS, killing the parent with `SIGKILL` can leave a child's running bash command alive.

Pi's `-e builtin:llama.cpp` cannot currently be loaded in a child. Startup is rejected before creating the child.

A stop during startup cannot forcibly interrupt extension initialization already in progress. Startup stops once initialization returns. If stopped before `session_start`, the child also skips `session_shutdown`.

During child shutdown, the extension separately attempts to close Pi's built-in MCP connections if an earlier extension's cleanup stalls. A running tool that ignores cancellation and never returns can prevent cleanup from starting. Third-party extension code and processes it starts may continue running.

## License

[MIT](LICENSE)
