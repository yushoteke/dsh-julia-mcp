# Kaimon Julia sessions for DeepSeek Harness

<img src="icon.svg" alt="Kaimon Julia sessions icon" width="88" align="right">

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) bundle that makes [Kaimon](https://github.com/kahliburke/Kaimon.jl) the default way an agent runs Julia.

With the bundle enabled, two things happen:

1. **Kaimon is started on demand.** The bundle reads Kaimon's port and API key
   from `~/.config/kaimon/config.json`. If nothing is listening on that port, it
   launches `kaimon --headless` detached and waits for the MCP endpoint. If
   Kaimon is already running (for example, your own TUI), it reuses it.
2. **Agents are guided to Kaimon.** The bundle registers the MCP server as
   `kaimon` (tools `mcp__kaimon__*`) and adds a system-prompt section telling
   the agent to prefer `start_session` / `ex` / `run_tests` over spawning a
   fresh `julia` process for every check.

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

## Toggle

Turn the **Kaimon Julia sessions** bundle on or off on the Plugins page.
Turning it off removes the MCP tools and the guidance from new agent steps. It
does not terminate a Kaimon server that may still be hosting live Julia
sessions.

## Session policy

The injected guidance tells agents to:

- **Prefer Kaimon** unless it is absolutely critical to run a fresh `julia`
  process from bash. Kaimon is typically about 7x faster than calling `julia`
  from bash because packages and compiled methods stay warm.
- **Reuse existing sessions, and do not be afraid to "disturb" a shared
  session.** The exception is the final verification phase, where proving that
  the work also runs standalone with a fresh `julia --project` process is
  valuable.
- **Start a fresh private Kaimon session for the turn** when no session is
  connected or the existing state would conflict:
  `mcp__kaimon__start_session(..., private=true)`. A private session belongs to
  that turn/agent and is safe to use without disturbing others.
- **Still allow a fresh bash `julia`** for final standalone verification, crash
  isolation, or when Kaimon genuinely cannot run the code. It is the exception,
  not the default.

## Configuration

The `kaimon-julia` row accepts:

| Field | Default | Meaning |
| --- | --- | --- |
| `autoStart` | `true` | Launch `kaimon --headless` when the configured port is closed. |
| `manageProjects` | `true` | Add the current session project to Kaimon's allowed projects. |
| `injectGuidance` | `true` | Add the Julia/Kaimon system-prompt section. |
| `startupTimeoutMs` | `30000` | How long to wait for a launched Kaimon to listen. |
| `kaimonCommand` | auto | Explicit path or command for launching Kaimon. |
| `projectPaths` | `[]` | Extra Julia project roots to allow without waiting for a session. |

The MCP row uses a 10-minute tool-call timeout so long evals and test suites
are not cut off at the default 60 seconds.

## Development

The bundle lives in `index.js`; `cordis.patch.yml` inserts the plugin row and
the Kaimon MCP client. There is no build step.

```sh
npm test
```

Run DSH with a local checkout by installing the directory with
`dsh plugin --profile <profile> add /absolute/path/to/dsh-julia-mcp`.

## License

[MIT](LICENSE)
