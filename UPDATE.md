# Update ukiyo

This procedure is for an agent that updates ukiyo on the computer of a user. A
person can do the same steps in a terminal. It applies to an installation from
git. See [INSTALL.md](INSTALL.md) for a new installation.

## Procedure

1. Run the update.

   ```bash
   ukiyo update
   ```

   The command does these steps:

   1. It gets the new commits from GitHub and prints them.
   2. It pulls them, installs the packages and builds the CLI.
   3. On a Mac with Apple silicon, it builds the desktop app, quits Ukiyo,
      replaces `/Applications/Ukiyo.app` and starts the app again.

   When there is no new commit, the command prints "ukiyo is up to date" and
   changes nothing.

2. If `ukiyo` is not found, or `update` is an unknown command, run the script
   in the folder of the installation. The default folder is `~/ukiyo`.

   ```bash
   cd ~/ukiyo && git pull --ff-only && node scripts/update.mjs --force
   ```

3. Tell the user the result: the version and the commits that the command
   printed, and that Ukiyo started again.

## Options

| Command | Result |
|---|---|
| `ukiyo update --check` | Prints the new commits. Changes nothing. |
| `ukiyo update --no-app` | Updates the CLI only. The app stays as it is. |
| `ukiyo update --force` | Builds the CLI and the app when there is no new commit. Use it to repair an installation. |

`npm run update` in the folder of the installation is the same as
`ukiyo update`.

## Troubleshooting

| Problem | Solution |
|---|---|
| Exit code 3, "this checkout has local changes" | The pull did not run. The output lists the changed files. Ask the user what to do with them. Do not discard or stash them without the approval of the user. |
| "the branch has no upstream branch" | The checkout is not on the default branch. Ask the user before you change the branch. |
| "This ukiyo is not a git checkout" | The command ran from the CLI inside the desktop app. Find the git installation, or install the new `.dmg` from the [releases page](https://github.com/wynlo/ukiyo/releases/latest). |
| The app build fails | Read the last lines of the output. The CLI is updated, and the old app stays installed. Run `ukiyo update --force` after the fix. |
| "Ukiyo did not quit" | Ask the user to quit Ukiyo. Then run `ukiyo update --force`. |
| The app shows the old version | Quit Ukiyo and open it again. If the version is still old, run `ukiyo update --force`. |
