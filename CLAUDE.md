# ukiyo

Notes for agents that work in this repository. The README describes the CLI. `app/` holds the
Electron desktop app.

## The installed app updates after each turn

The user reviews changes in `/Applications/Ukiyo.app`, not in a dev server. A Stop hook keeps that
app current, so do not ask the user to rebuild, and do not run the build by hand at the end of a
turn.

- Hook: `.claude/settings.json`, event `Stop`. It runs `app/scripts/reinstall-if-changed.mjs` in
  the background when a turn ends.
- The script compares the change times of the build inputs with `app/release/.installed`. If no
  input is newer, it exits and does nothing.
- If an input is newer, it runs `npm run reinstall` in `app/`. That command builds the CLI and the
  app, quits Ukiyo, replaces `/Applications/Ukiyo.app` and starts it again. It takes about 40
  seconds.
- If the build fails, the script exits with code 2 and the hook sends the last lines of
  `app/release/reinstall.log` to the agent. Fix the error. The next turn end runs the build again.

Build inputs: `src/`, `prompts/`, `skills/`, `package.json`, `app/src/`, `app/resources/`,
`app/scripts/` and `app/package.json`. The list is `WATCHED` in `reinstall-if-changed.mjs`. Add a
path there when the app starts to bundle it.

### Usage

Run the same step by hand when you must see a change in the app before the turn ends:

```bash
cd app && npm run reinstall
```

Set `UKIYO_NO_REINSTALL=1` to turn the hook off for a session, for example during a long refactor
that does not build.

### Limits

- macOS only. The script exits on other platforms.
- One build runs at a time. `app/release/.reinstall.lock` blocks a second build. A turn that ends
  during a build does not start another one. The next turn end installs those changes.
- All sessions share one checkout and one installed app. The hook installs the working tree as it
  is, which includes the unfinished edits of other sessions.
- The hook loads when a session starts. A session that started before the hook was added does not
  run it.

## Checks

- `npm run typecheck` and `npm run check` in the repository root.
- `npm run typecheck` in `app/`.
