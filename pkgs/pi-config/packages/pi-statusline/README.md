# pi-statusline

Custom two-line footer for the [pi coding agent](https://github.com/earendil-works/pi).
Replaces pi's built-in interactive footer via `ctx.ui.setFooter()`.

The footer mounts in interactive TUI sessions only. In print, JSON, and RPC
modes the extension loads but does not mount, and `/statusline` reports that
interactive mode is required.

## Layout

```
Line 1:  ~/source/repos/dotfiles.git (main) • my-session
Line 2:  ↑12.4k ↓3.2k | R1.2k W0 CH68.3% | ████░░░░░░░░░░░░░░░░ 34.3% (90k/262k) | auto·16k/20k | 42.3 tps      local/unsloth--Qwen4-35B-A4B • high
```

Line 1: cwd (`~`-abbreviated), git branch when inside a repository, session
name when set.

Line 2, left to right:

- **Token totals** — `↑<input> ↓<output>` for the session.
- **Cache stats** — `R<reads> W<writes> CH<hit rate>%`, matching pi's built-in
  footer.
- **Context** — `█░` bar, percent, and tokens used vs. context window. Warning
  color above 70%, error above 90%. After compaction, shows `?/<window>` until
  the next usage arrives.
- **Compaction** — `auto·16k/20k` when auto-compaction is enabled (reserve and
  keep tokens); `manual` when it is disabled.
- **tps** — output tokens per second (below).
- **Model** (right-aligned) — `(provider)` only when more than one provider is
  available, then the model id, then `• <effort>` for reasoning models (`off`
  is shown explicitly).

Statuses set by other extensions via `ctx.ui.setStatus()` are appended below
as extra lines, matching the built-in footer.

### Placeholders

Every enabled section is always rendered; sections do not appear or disappear
between turns. A stat that cannot be computed yet shows `--`:

- `↑-- ↓--` until the first usage is recorded. Once usage exists, real values
  render, including genuine zeros (`↑0` for a fully-cached prompt).
- `R-- W-- CH--%` until computable. The hit rate stays `--` while the latest
  assistant message has no prompt tokens.
- `-- tps` until the first completed response.

### Separators

Sections are separated by a dim ` | `. Items within a section stay
space-joined: `↑↓` is one segment, and the context bar with its percent/token
readout is one group. When a segment drops on a narrow terminal its separators
collapse; a grouped segment whose predecessor dropped regains its separator.

### Tokens/sec

Output tokens per second, measured per assistant response (`message_start` to
`message_end` wall time) and aggregated as a cumulative average across
completed responses. The in-progress response is blended in live and marked
with a trailing `…`. Aborted and errored responses are excluded. State resets
on model or thinking-level change.

Live counts during streaming use a chars/4 estimate: the local provider
reports usage only in the final stream chunk, so completed-response rates use
the authoritative `usage.output`.

### Narrow terminals

Droppable sections are removed lowest-priority-first: context bar, cache
stats, token totals. Core sections (context readout, compaction, tps, model,
effort) are kept; the right-aligned model group is truncated last, matching
pi's built-in footer.

## Configuration

Settings live in `settings.json` under `packageSettings` and are read through
`pi-config-utils`. The file is built into the Nix package and read-only in the
jail; the extension never writes to it.

```jsonc
"packageSettings": {
  "extensions": {
    "local:pi-statusline": {
      "enabled": true,                // false: footer not mounted; built-in footer stays
      "showTokenTotals": true,        // ↑/↓ section
      "showCacheHit": true,           // R/W/CH section
      "showSessionName": true,        // line 1
      "showContextBar": true,         // █░ bar
      "showCompactionReserves": true, // auto·16k/20k vs bare auto/manual
      "showTps": true
    }
  }
}
```

Unknown keys are ignored; a missing or malformed block falls back to all-true
defaults.

### Toggle command

`/statusline [on|off|toggle]` toggles the footer for the current session only.
Nothing is persisted: the agent dir is a tmpfs, and every session starts from
the configured value. Use `settings.json` for permanent changes.

## Constraints

- No emoji in rendered output, config, docs, or tests — a repo-wide rule
  enforced by `tests/no-emoji.test.ts`. Only width-1 ASCII and non-emoji
  Unicode (`↑↓ · • … █░`).
- No registry dependencies. The only dependency is `pi-config-utils`
  (`workspace:*`). Imports of host-provided pi packages
  (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`) are resolved by
  pi to its own copies at load time and are deliberately not declared as
  `peerDependencies`: bun >= 1.1 auto-installs peer deps, which would pull
  pi's full dependency tree (~120 packages) into the offline bun2nix build.
  `bun.nix` must remain unchanged as this package evolves.
- Rendering is defensive: `render()` is wrapped in try/catch and falls back to
  a minimal line, so a footer bug cannot take down the TUI.

## Structure

```
extensions/index.ts   # pi integration: events, mount/unmount, theme colors
src/speed.ts          # tokens/sec accounting (pure)
src/format.ts         # section formatters (pure)
src/layout.ts         # responsive line assembly, drop order (pure)
src/metrics.ts        # session usage totals, render cache (pure)
src/config.ts         # settings schema, fail-soft defaults
tests/                # bun test; no pi imports outside extensions/
```

The footer re-renders on session lifecycle, model and thinking-level
selection, message streaming, compaction, and branch events. Streaming
updates are throttled to 250 ms; compaction settings are re-read from
`settings.json` at most every 2 s.

## Tests

```sh
nix develop .#js --command bun test          # workspace-wide
nix build .#checks.x86_64-linux.pi-packages  # Nix check phase (offline)
```
