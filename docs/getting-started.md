# Getting started with Ukiyo

This page is for a team member who uses Ukiyo for the first time. It uses the
desktop app. The [README](../README.md) describes the CLI.

## Requirements

- A Mac with Apple silicon.
- A ChatGPT account with access to image generation in Codex.
- A project folder with a `ukiyo.json`. Ask the project owner for the repository.

You do not need Node or the ukiyo repository.

## Installation

1. Download `Ukiyo-<version>-arm64.dmg` from the
   [releases page](https://github.com/wynlo/ukiyo/releases/latest).
2. Open the file and move Ukiyo to Applications.
3. Right-click Ukiyo in Applications and select Open. macOS asks one time,
   because the build is not signed.

## Setup

The app shows a setup checklist. Complete the steps in sequence.

1. **Codex CLI.** Select "Copy command", paste the command into Terminal, and run it.
2. **Codex login.** Select the button. Terminal opens with `codex login`. Sign
   in with your own account. Your image quota is your own.
3. **Project.** Select "Add a project" and choose the folder of your project.

## Usage

1. Open **Targets**. Each row is one piece of art from the manifest.
2. Select a target. The detail shows its files and the commands that it needs.
3. Open **Stage** to see the art at game scale. Use Space to play or pause, the
   arrow keys to step, and `+` and `-` to zoom.
4. Open **Review**. Use `A` to approve and `R` to reject. Write a note for each
   reject: say what to change. Then select "Copy prompt" and paste it into the
   agent session.
5. Open **Queue** to see the generations that wait for the quota.

## Rules

- Art ships only after you approve it. An agent does not approve art for you.
- A generation uses your image quota. When the image limit is
  reached, the title bar shows the reset time. When the quota is at 80% or more, the app adds work to the queue.
- The app does not change the manifest. Edit `art/manifest.json` in the
  repository, or ask an agent session.

## Troubleshooting

See the Troubleshooting table in the [README](../README.md#troubleshooting).
