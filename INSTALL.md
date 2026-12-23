# Install ukiyo

This procedure is for an agent that installs ukiyo on the computer of a user. A
person can do the same steps in a terminal. To update an installation, use
[UPDATE.md](UPDATE.md).

The procedure installs:

- The `ukiyo` command.
- The ukiyo skill for Claude Code, in `~/.claude/skills/ukiyo`.
- The Ukiyo desktop app in `/Applications`, on a Mac with Apple silicon only.

The app is built from the source. It does not need the `.dmg` from the releases
page, and macOS does not block it.

## Requirements

- macOS, Linux or Windows. The desktop app needs a Mac with Apple silicon.
- `git`.
- Node 22.12 or newer, with `npm`.
- About 2 GB of free disk space.
- A ChatGPT account with access to image generation in Codex.

## Procedure

Do the steps in sequence. Stop at a step that fails, and tell the user the
error.

1. Check the tools.

   ```bash
   git --version && node --version && npm --version
   ```

   If Node is missing or older than 22.12, ask the user before you install it.
   Use the version manager that the user has (`nvm`, `fnm`, `volta`) or
   Homebrew (`brew install node`).

2. Check for an installation.

   ```bash
   command -v ukiyo
   ```

   If the command prints a path, ukiyo is installed. Stop, and do the procedure
   in [UPDATE.md](UPDATE.md).

3. Clone the repository. Use `~/ukiyo` unless the user gives another folder.

   ```bash
   git clone https://github.com/wynlo/ukiyo.git ~/ukiyo
   ```

4. Run the setup script. It takes 2 to 5 minutes. On a Mac it quits Ukiyo if
   the app is open, replaces `/Applications/Ukiyo.app` and starts the app.

   ```bash
   cd ~/ukiyo && npm run setup
   ```

5. Install the Codex CLI if `codex --version` fails.

   ```bash
   npm install -g @openai/codex
   ```

6. Ask the user to run `codex login` in a terminal and to sign in with their
   own account. Do not sign in for the user. Wait until the user confirms.

7. Turn on image generation in Codex.

   ```bash
   codex features enable image_generation
   ```

8. Verify the installation. Each line of the output must start with `✓`.

   ```bash
   ukiyo --version && ukiyo -C ~/ukiyo/examples/axolotl/ukiyo.json doctor
   ```

9. Tell the user the result:

   - The version that `ukiyo --version` printed.
   - The folder of the installation. The user must keep it, because the
     `ukiyo` command and the skill are links to it.
   - On a Mac: Ukiyo is open. The user adds a project folder in the Setup view.
   - To update, the user asks an agent to update ukiyo.

## Troubleshooting

| Problem | Solution |
|---|---|
| `npm link` fails with `EACCES` | The global npm folder belongs to root. Ask the user before you change it. Then set a prefix that the user owns: `npm config set prefix ~/.npm-global`, add `~/.npm-global/bin` to the `PATH`, and run `npm run setup` again. |
| `ukiyo: command not found` after the setup | The global npm `bin` folder is not on the `PATH`. `npm prefix -g` prints the folder. Add its `bin` folder to the `PATH`. |
| The skill was not linked | `~/.claude/skills/ukiyo` is a real folder. Ask the user before you move it. Then run `ukiyo skill install`. |
| The app build fails | Read the last lines of the output. Run `cd ~/ukiyo && npm run setup` again after the fix. To install the CLI only, run `node scripts/update.mjs --setup --no-app`. |
| "Ukiyo did not quit" | Ask the user to quit Ukiyo. Then run `npm run setup` again. |
| `doctor` shows `✗ provider:codex` | Do steps 5 to 7 again. The detail lines below the check give the cause. |
