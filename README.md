# Kaimon Julia sessions for DeepSeek Harness

<img src="icon.svg" alt="Kaimon Julia sessions icon" width="88" align="right">

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) bundle that makes [Kaimon](https://github.com/kahliburke/Kaimon.jl) the default way an agent runs Julia.

With the bundle enabled, two things happen:

1. **Kaimon is started on demand.** The bundle reads Kaimon's port and API key
   from `~/.config/kaimon/config.json`. If nothing is listening on that port, it
   launches `kaimon --headless` detached and waits for the MCP endpoint. If
   Kaimon is already running (for example, your own TUI), it reuses it.
2. **Direct Julia shell calls are intercepted.** The bundle registers the MCP
   server as `kaimon` (tools `mcp__kaimon__*`) and adds a `tools/pre-execute`
   guard. When Kaimon's tools are available to the agent's step, `bash` and
   `pwsh` calls that invoke Julia are denied before they run. The agent is told
   to use the Kaimon tools instead.

The guard is used instead of a system-prompt instruction because prompt-only
guidance can fade in long sessions. It intercepts the command at the point of
execution. The guard only fires while `mcp__kaimon__*` tools are admitted for
the step; if Kaimon is unavailable, direct shell calls are left alone so the
agent is not locked out.

It also adds the current Julia project to Kaimon's allowed-projects list
(`~/.config/kaimon/projects.json`) when needed, so `start_session` works
without a manual Config-tab step. Existing disabled entries are respected, and
an unreadable file is never overwritten.

## Install

Package: `dsh-julia-mcp` · Plugin title: **Kaimon Julia sessions**

### Requirements

- DeepSeek Harness `>= 0.2.0`
- Node.js 22 or newer (provided by DSH)
- Kaimon installed and configured once on the machine. Run `kaimon` in a
  terminal, or `kaimon --setup-defaults`, and make sure `kaimon` is on `PATH` or
  in `~/.julia/bin`. The bundle does not run the setup wizard.

### From GitHub

In DSH Desktop, open **Plugins → Add plugin**, enter

```text
github:yushoteke/dsh-julia-mcp
```

install it, and choose **Enable now**. Alternatively use the CLI:

```sh
dsh plugin --profile <profile> add github:yushoteke/dsh-julia-mcp
```

The package is plain JavaScript, so installing from Git needs no build script
approval. To pin the exact code you install, append a commit SHA:
`github:yushoteke/dsh-julia-mcp#<sha>`.

### From a local checkout

```sh
dsh plugin --profile <profile> add /absolute/path/to/dsh-julia-mcp
```

## Interception

When the agent tries to run a shell command that starts Julia, the `bash` or
`pwsh` call is denied with a message like:

> All Julia calls will be intercepted. Use the Kaimon tools instead of invoking
> `julia` from bash or PowerShell. Start or reuse a session with
> `mcp__kaimon__start_session(project_path="...")`, then run the code with
> `mcp__kaimon__ex` or `mcp__kaimon__run_tests`. If you need to test on a fresh
> Julia session, use
> `mcp__kaimon__manage_repl(command="restart", session="<key>")`. Restart clears
> Julia state and preserves the session key.

The guard detects common direct forms: absolute `julia` paths, custom
`julia-*` launchers, environment assignments, wrappers such as `env`,
`timeout`, `nohup`, `sudo`, `xargs`, and `watch`, nested `bash -c` or
`pwsh -Command` scripts, and command substitutions. It ignores mentions of
"julia" in arguments, such as `grep` or `echo`, and heredoc bodies.

It does not intercept indirect execution, such as Julia started by `make` or by
a shell script that the command runs. Those cases are outside this guard's
scope.

### Fresh sessions

Kaimon's `start_session` reuses a running session for the same project. To get
a clean Julia state for testing, call:

```text
mcp__kaimon__manage_repl(command="restart", session="<key>")
```

Restart clears all Julia state and preserves the session key. Use
`mcp__kaimon__start_session(project_path="...", private=true)` only when you
need your own session; it returns that same private session on later calls.

## Toggle

Turn the **Kaimon Julia sessions** bundle on or off on the Plugins page.
Turning it off removes the MCP tools and the interception guard. It does not
terminate a Kaimon server that may still be hosting live Julia sessions.

## Configuration

The `kaimon-julia` row accepts:

| Field | Default | Meaning |
| --- | --- | --- |
| `autoStart` | `true` | Launch `kaimon --headless` when the configured port is closed. |
| `manageProjects` | `true` | Add the current session project to Kaimon's allowed projects. |
| `startupTimeoutMs` | `30000` | How long to wait for a launched Kaimon to listen. |
| `kaimonCommand` | auto | Explicit path or command for launching Kaimon. |
| `projectPaths` | `[]` | Extra Julia project roots to allow without waiting for a session. |

The MCP row uses a 10-minute tool-call timeout so long evals and test suites
are not cut off at the default 60 seconds.

## Development

The bundle lives in `index.js`; `guard.js` contains the shell-command detector,
and `cordis.patch.yml` inserts the plugin row and the Kaimon MCP client. There
is no build step.

```sh
npm test
```

Run DSH with a local checkout by installing the directory with
`dsh plugin --profile <profile> add /absolute/path/to/dsh-julia-mcp`.

## License

[MIT](LICENSE)
