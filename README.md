<p align="center"><img src="https://raw.githubusercontent.com/ArpitK24/OwnKey/main/assets/keeper.svg" alt="Keeper, the OwnKey mark: an orange key with one inspecting eye, holding a magnifying glass" width="120"></p>

<h1 align="center">OwnKey</h1>

<h3 align="center">The pull request reviewer that checks its own work, runs in your CI, and answers to your key.</h3>

<p align="center">
  Every finding is investigated in your repository and double-checked against the real code before it is posted. Summaries, inline one-click fixes, incremental reviews and <code>@ownkey</code> chat, all from your own GitHub Actions.<br>
  Choose OpenAI, Anthropic, Gemini, or Ollama. Review content goes to your configured provider. Use a local Ollama model to keep inference on your machine.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/ownkey"><img src="https://img.shields.io/npm/v/ownkey.svg" alt="npm version"></a>
  <a href="https://github.com/marketplace/actions/ownkey-review"><img src="https://img.shields.io/badge/GitHub%20Action-OwnKey%20Review-blue.svg" alt="GitHub Action"></a>
  <a href="https://github.com/ArpitK24/OwnKey/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="license"></a>
</p>

<p align="center">
  <a href="#set-it-up-in-two-minutes">Set up</a> &nbsp;&middot;&nbsp;
  <a href="#why-run-your-own-reviewer">Why self-host</a> &nbsp;&middot;&nbsp;
  <a href="#measuring-review-quality">Benchmark</a> &nbsp;&middot;&nbsp;
  <a href="#in-your-terminal">CLI</a> &nbsp;&middot;&nbsp;
  <a href="https://ownkey.qzz.io/docs">Docs</a> &nbsp;&middot;&nbsp;
  <a href="https://github.com/ArpitK24/OwnKey/blob/main/CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/ArpitK24/OwnKey/main/assets/pr-review.png" alt="An OwnKey review on a pull request: summary, walkthrough table, review effort, and an inline comment on a missing await with a one-click suggested fix" width="820">
  <br><sub>Real output from <code>gpt-oss:120b</code> on Ollama Cloud, on a sample pull request.</sub>
</p>

---

## Set it up in two minutes

1. Add your model key as a repository secret (Settings, then Secrets and variables, then Actions). The workflow passes it to OwnKey at runtime. Keep the key out of your repository.
2. Commit this workflow:


```yaml
# .github/workflows/ownkey.yml
name: OwnKey review
on:
  pull_request:
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]

permissions:
  contents: read
  pull-requests: write
  issues: write
  security-events: write

concurrency:
  group: ownkey-${{ github.event.pull_request.number || github.event.issue.number }}
  queue: max

jobs:
  review:
    # Comments on issues (not pull requests) need nothing from OwnKey
    if: github.event_name != 'issue_comment' || github.event.issue.pull_request
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: ArpitK24/OwnKey@v1
        with:
          provider: anthropic
          fail-on: ${{ vars.OWNKEY_FAIL_ON }}
          api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

Open a pull request from a branch in the same repository and the review appears within a few minutes. With Ollama Cloud, use `provider: ollama`, `endpoint: https://ollama.com`, `model: gpt-oss:120b`, and your Ollama key as `api-key`.

### What lands on the pull request

- **Summary and walkthrough.** One comment at the top of the pull request says what the change does, groups the changed files by purpose, estimates the review effort, points at the places worth a close look, and draws a sequence diagram when a flow between components changes. It is updated in place on every push.
- **Review Receipts.** Expand **Why OwnKey confirmed this** to see the second-pass verifier’s explanation, the lines it checked and a link to the reviewed revision when available.
- **Inline comments with one-click fixes.** Each finding is a review comment on the exact line, with the reasoning. When the fix is a clean replacement of those lines, it comes as a GitHub suggestion, so "Commit suggestion" applies it.
- **Incremental reviews.** On a new push, only the commits since the last review are reviewed, and a problem already raised in a thread is never posted twice.
- **Chat.** Mention `@ownkey` in a comment or a review thread to ask about the code. It reads the repository before it answers, and in a thread it answers about that line.
- **Commands.** `@ownkey review`, `@ownkey full review`, `@ownkey summary`, `@ownkey pause`, `@ownkey resume`, `@ownkey help`.
- **Repository rules and learnings** in `.ownkey.yml` (see the next section).

Preview the whole thing locally before you push, with no GitHub access at all:

```bash
ownkey pr review --base origin/main
```

### Review a large pull request in batches

Set `max-files: 25` in the Action or `reviews.max_files: 25` in the repository configuration. With 63 eligible files, the first posted review covers 25. A user with repository write access can comment `@ownkey review` twice to reach 50 and then 63. Wait for each update before continuing if your GitHub installation lacks `queue: max`. The latest summary shows the current batch, the remaining count and short descriptions of earlier confirmed issues. Earlier inline comments stay in their threads. Long lists are shortened to fit GitHub's comment limit.

- Required PR checks (`fail-on`) determine required coverage from the base commit, run even when automatic reviews are paused, and check all confirmed findings regardless of reporting severity. They publish a separate summary and never advance conversation progress. Increase the file limit to cover the whole PR for a required check.
- The base, initial checkout, PR head and current checkout can each restrict model access through `.gitignore` and `.ownkeyignore`. If a required path is private, the check stops before contacting the model and exits with code 2. Review the policy change separately before retrying. Private context files are also unavailable to review tools.
- Except for help, comment commands require repository write access. OwnKey checks the comment author's permission before acting.
- The summary comment holds progress. Use a writable token and serialize runs per PR as in the example above. Local previews and dry runs do not save progress.
- `@ownkey review` continues the current range. `@ownkey full review` restarts from the first batch. `@ownkey resume` only turns automatic reviews back on. A summary refresh does not advance coverage.
- A new push restarts the unfinished range from the last completed checkpoint. A changed base, model, review policy or eligible file list invalidates partial progress. Incomplete verification retries the same batch. If confirmations are pending, retry with the original file limit or a larger one. A smaller retry could count the same finding twice.
- Rerunning a job after a failed reply cannot advance the same review command twice. Post a new comment to request the next batch. The summary keeps the latest 128 review command IDs per comment type and skips older IDs.
- Upgrade all posting clients together. The first update migrates the summary to a versioned marker. Older clients may post a separate summary during rollback. When you upgrade again, OwnKey resumes from the versioned summary and ignores later legacy updates. Preserve that comment until you finish the review.
- JSON includes `progress.reviewed`, `total`, `remaining`, `confirmed`, `files` and `retry` for batched reviews. Findings, receipts and SARIF describe the current run. Save each run's artifacts for complete detail.

**Required checks** run independently. A `--fail-on` run checks the full range from the beginning every time. Completing a conversation review cannot clear a required check. If the gate exits 3, raise the limit to cover all eligible files and rerun the check.

### Inspect a Review Receipt

For example, a reviewer might flag a missing `await` on line 5. The verifier can explain that the handler returns success before the database write finishes. Follow the commit link to check that claim against line 5, even if the inline comment landed on a nearby changed line.

```bash
ownkey review --base origin/main --format json
ownkey pr review --pr 42 --repo owner/name --dry-run --json-output review.json
```

Each confirmed finding in the current run includes a `receipt` with the verifier’s `reason`, `file`, focus `line`, checked range (`startLine` through `endLine`), `source` and `revision`. GitHub reviews can also include a permalink in `url`. Deleted files use the revision before deletion. OwnKey checks the file contents against Git before attaching a revision. Staged and working-tree snapshots have a null revision.

Receipts reuse the existing verification call. They add no model requests and leave severity and CI thresholds unchanged. A confirmation is a model assessment that you can check yourself. Unverified findings have no receipt. Missing or potentially sensitive reasons appear as null. Explanations are limited to 400 characters and filtering cannot catch every secret. Treat exported reports as sensitive. If a PR summary runs out of space, use JSON for the full list.

This prints the summary comment and every inline comment exactly as they would be posted.

| Input | Default | Description |
|---|---|---|
| `provider` | required | `openai`, `anthropic`, `gemini`, or `ollama`. |
| `api-key` | | Provider key, from a repository secret. For Ollama Cloud, your Ollama key. |
| `model` | provider default | Any model your key can access. |
| `endpoint` | | Ollama URL (`https://ollama.com` for Ollama Cloud) or an OpenAI-compatible base URL. |
| `severity` | `.ownkey.yml`, else `low` | Minimum severity to report. |
| `fail-on` | | Fail the job when a confirmed finding is at or above this severity. Gated runs review the full PR up to the file limit, including on reruns. If eligible files remain over the limit, the check cannot pass. This can increase model usage. |
| `max-files` | `.ownkey.yml`, else `25` | Maximum changed files to review per run. |
| `max-steps` | `6` | Tool rounds the reviewer may use to investigate. |
| `comment` | `true` | Post on the pull request. With `false`, results go only to the job summary and SARIF. |
| `upload-sarif` | `true` | Upload findings to GitHub code scanning. |
| `base` | `HEAD~1` | For `push` events only: the ref to review against. |
| `version` | `latest` | OwnKey version from npm. |

Leave the repository variable `OWNKEY_FAIL_ON` unset for optional reviews, or set it to `high` to require the severity gate. Keep the job enabled for fork PRs. [GitHub withholds repository secrets by default](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflows-in-forked-repositories). When the provider key is unavailable on a fork, the action skips an optional review with a notice and fails a configured gate. Neither case produces a review or SARIF file. A job skipped by a workflow condition can satisfy a required check without evaluating the gate.

To review a fork locally, check out the PR and run `ownkey review --base origin/main` with your configured provider. Keep untrusted PR code away from privileged workflow credentials.

### .ownkey.yml

Put `.ownkey.yml` at the repository root to tune reviews for your codebase. Every key is optional. It applies to `ownkey review` in your terminal and to the pull request bot.

```yaml
reviews:
  profile: chill            # chill: bugs and security only. assertive: also style, tests, refactors.
  severity: low             # minimum severity to report
  max_files: 25
  instructions: |
    Money is stored in integer cents.
  path_instructions:
    - path: "src/api/**"
      instructions: Every handler must check the session before touching the database.
    - path: "**/*.test.ts"
      instructions: Only flag tests that cannot fail.
  path_filters:             # a leading ! excludes
    - "!dist/**"
    - "!**/*.generated.ts"
  summary: true
  walkthrough: true
  inline_comments: true
  incremental: true
  auto_review:
    enabled: true
    drafts: false
    ignore_title_keywords: ["WIP", "DO NOT REVIEW"]
    base_branches: []       # empty reviews pull requests into any branch

learnings:                  # what your team taught the reviewer
  - We validate request bodies with zod at the route layer; do not flag missing manual checks there.
  - Logging with console.error is intended in scripts/.
```

### Pre-commit hook

```bash
# .git/hooks/pre-commit
#!/bin/sh
exec ownkey review --staged --fail-on high
```

## Why run your own reviewer

Hosted review bots are a GitHub App: your code goes to the vendor, the vendor picks the model, and you pay per developer. OwnKey keeps all of that in your hands, and adds what a hosted service can't give you.

| | OwnKey | A hosted review app |
|---|---|---|
| **Where the review runs** | Your GitHub Actions runner | The vendor's servers |
| **Who sees your code** | The model provider you chose, or no one with a self-hosted Ollama | The vendor, plus the model providers it uses |
| **Which model** | Any model on your key: GPT, Claude, Gemini, Ollama, or any OpenAI-compatible endpoint | The vendor's choice |
| **What it costs** | Free and MIT licensed; you pay your provider for tokens | A subscription, usually per developer |
| **Proof before you trust it** | `ownkey bench` scores your model on seeded bugs and clean changes, on your own machine | Published claims |
| **Leaving** | Delete one workflow file | Uninstall the app from your organization |

## How a review works

OwnKey sends the model your changed files and the diff, then lets it investigate before it answers, much like a teammate who opens a few files before leaving a comment. With read-only tools, it can:

- read any file in the repository, with line numbers
- search the codebase with a regular expression
- list a folder

Each step is printed as it happens:

```text
  Investigating the repository before reporting...
  │ search /findOrder\(/
  │ read src/orders.ts
```

That's how it catches bugs that only show up across files, such as a lookup that can return `undefined`, a value in cents compared against dollars, or an async loader used without `await`. It also stays quiet about code that is already guarded elsewhere. Files ignored by `.gitignore` or `.ownkeyignore` are never readable. Use `--max-steps <n>` to cap the investigation (default 6 rounds), or `--quick` for the old single-pass review.

Before anything is reported, a second, skeptical pass checks each finding against the real code around its line and drops the ones the code does not support, such as a syntax error that is not there. If verification fails, returns a partial response, or is skipped with `--no-double-check` or `--quick`, findings without a verdict are marked unverified. They appear in reports and in the PR summary, while confirmed findings can appear inline and trigger `--fail-on`. Large changes are fitted to the model's context: the diff always goes in, and files that do not fit are left for the agent to read with its tools.

## Measuring review quality

`ownkey bench` shows how well a model reviews before you trust it with your pull requests. It runs a fixed set of small cases, each a throwaway git repository with one staged change:

- **Bug cases** plant one real defect: an off-by-one, SQL injection, a missing `await`, a null dereference, a hardcoded secret, path traversal, command injection, an inverted auth check, a mutable default argument, a numeric sort with the string comparator, a switch fallthrough, and `is` used to compare strings. They cover JavaScript, TypeScript, and Python.
- **Control cases** are correct changes. Anything reported there at medium severity or above is a false alarm.

```bash
ownkey bench                                  # all cases with your configured model
ownkey bench --model claude-opus-5-5          # compare another model on the same key
ownkey bench --format markdown --output bench.md
```

It reports **recall** (planted bugs reported within 3 lines of the defect with a matching type), **precision** (one match per planted defect divided by unique matches, duplicate matches, and unmatched findings at medium or above), and how many controls completed without false alarms. Bench runs in temporary directories and stores nothing, but it does send every case to your provider. A full run is 19 cases: one call each with `--quick`, a few each in agentic mode.

### Historical results

These results used the earlier scorer, which counted every matching finding toward precision.

OwnKey 1.6.0, gpt-oss:120b on Ollama Cloud, 2026-11-08, agentic with the double check: **13 of 15 planted bugs caught, 0.93 precision, and no false alarms on any of the 4 correct changes.** The double check is what took false alarms on correct changes from 2 of 4 to none.

Earlier, one run of all 19 cases (15 bugs, 4 controls) on Ollama Cloud, 2026-10-24, OwnKey 1.4.0:

| Model | Mode | Recall | Precision | Controls with false alarms |
|---|---|---|---|---|
| `gpt-oss:120b` | agentic | 15/15 | 0.60 | 2 of 4 |
| `gpt-oss:120b` | quick | 14/15 | 0.44 | 4 of 4 |
| `gemma4:31b` | agentic | 14/15 | 0.88 | 1 of 4 |
| `gemma4:31b` | quick | 15/15 | 0.76 | 4 of 4 |

Both models catch nearly every planted bug either way. Investigating first mostly cuts noise: on correct changes, the agentic reviewer flagged half or fewer of the controls, against all four in a single pass. A single run on 19 small cases is a smoke test, not a leaderboard, so run `ownkey bench` on your own model before you rely on it.

## In your terminal

The same reviewer runs before you push. `ownkey review` checks staged changes, uncommitted work, or a branch against its base, and every finding comes with a patch you can apply and verify, then undo.

```text
review  ->  apply --verify  ->  undo
 diff        patch + test        restore
```

<p align="center">
  <a href="https://github.com/ArpitK24/OwnKey/blob/main/assets/ownkey-demo.mp4"><img src="https://raw.githubusercontent.com/ArpitK24/OwnKey/main/assets/ownkey-demo.gif" alt="OwnKey reviewing staged changes, applying a fix verified by tests, and commenting on a pull request" width="820"></a>
  <br><sub><a href="https://github.com/ArpitK24/OwnKey/blob/main/assets/ownkey-demo.mp4">Watch in 1080p</a></sub>
</p>

| | |
|---|---|
| **Reviews what changed** | Only the lines in your diff, with a severity, the reasoning, and a code frame. |
| **Verified fixes** | `apply --verify "npm test"` runs your checks after each fix and reverts it if they fail. |
| **Safe by default** | Each apply makes a backup first; `undo` restores it. |
| **Built for CI and hooks** | SARIF for code scanning, Markdown, JSON, and `--fail-on` exit codes. |
| **Standalone** | Everything lives in `~/.ownkey`. No account, no telemetry, no required database. |

## Requirements

- Node.js 18 or later
- An API key for OpenAI, Anthropic, or Google Gemini, **or** a running [Ollama](https://ollama.com) server

## Installation

```bash
npm install -g ownkey
ownkey --version
```

### Upgrading to 1.7.0

Upgrade shared CLI installations and GitHub workflows together. Back up settings and credentials before changing provider settings. Keep the PR summary comment so OwnKey can resume unfinished reviews.

The GitHub Action and the CLI have separate versions. For a reproducible setup, use `ArpitK24/OwnKey@v1.7.0` with `version: '1.7.0'` under `with`. The floating `@v1` Action installs the latest npm release by default.

After upgrading, run `ownkey doctor --offline` in a repository to check configuration and preview coverage. See the [release notes](https://github.com/ArpitK24/OwnKey/blob/main/CHANGELOG.md#170) for credential and review changes.

## Quick start

**1. Configure a provider**

```bash
# Hosted providers
ownkey config --provider openai    --api-key sk-...
ownkey config --provider anthropic --api-key sk-ant-...
ownkey config --provider gemini    --api-key AIza...

# Fully local, no key required
ownkey config --provider ollama --model qwen2.5-coder:latest
```

Any model your key can access works. Set it with `--model`; OwnKey does not maintain a model allowlist.

**2. Review your changes**

```bash
cd my-repo
ownkey review                         # staged changes, or uncommitted work if nothing is staged
ownkey review --base origin/main      # everything on this branch
```

**3. Apply fixes, verified**

```bash
ownkey apply                          # list pending suggestions
ownkey apply <id> --dry-run           # preview the diff, write nothing
ownkey apply <id> --verify "npm test" # apply, run tests, revert automatically on failure
ownkey apply --all --severity high    # apply everything rated high or critical
```

**4. Undo if needed**

```bash
ownkey undo --last                    # restore the most recent apply
ownkey undo --list                    # recent applies
```

For a whole-project audit of any folder, git or not, use `ownkey suggest .`

## Interactive session

Run `ownkey` with no arguments in any project folder and it opens a session for that folder. The header shows the repository, branch, how many files changed, and which model is reviewing. Then type any command without the `ownkey` prefix:

```text
› review --staged
› apply 3 --verify "npm test"
› undo --last
› bench --case off-by-one
```

Tab completes commands and their flags, the arrow keys walk your history (kept in `~/.ownkey/history`), `help` lists every command, and Ctrl+D leaves. Commands run exactly as they do from the shell, including interactive prompts like the `config` wizard. Ctrl+C stops the running command without closing the session.

### Keeper

Keeper is OwnKey's mark in the terminal: one small key, `◉━┳┳`, whose round bow shows what OwnKey is doing.

```text
◉━┳┳  OwnKey 1.5.0  ·  AI code review on your own keys
◐━┳┳  Investigating the repository before reporting 4.2s · 3 lookups
◉━┳┳!  2 findings  1 high · 1 medium
●━┳┳  All clear  no issues in staged changes
```

- While a review works, the bow turns like a key in a lock, beside the elapsed time and the number of lookups.
- When it finishes, the bow raises an alarm if it found issues, turns green if all is clear, and shows `×` if something went wrong. The session prompt keeps that look until your next command.
- It takes four cells on one line and disappears below 24 columns.

Keeper only moves on an interactive terminal. In CI, pipes, and `--format json|sarif|markdown` output it never appears, so logs and reports stay clean. Set `OWNKEY_REDUCED_MOTION=1` to keep it still, or `OWNKEY_NO_MASCOT=1` to hide it.

Outside an interactive terminal (pipes, scripts, CI), or with `OWNKEY_NO_UI=1` set, a bare `ownkey` prints help as before. Every subcommand behaves the same with or without the session.

## Commands

| Command | Purpose |
|---|---|
| `ownkey` | Open the interactive session for the current folder. |
| `ownkey config` | Set the AI provider, model, endpoint, and optional database. Run with no flags for an interactive wizard. |
| `ownkey doctor [path]` | Check provider setup, repository settings and file selection before a review. |
| `ownkey review [path]` | Review git changes: staged, uncommitted, or a branch against its base. |
| `ownkey suggest [path]` | Audit a whole folder and store suggestions. |
| `ownkey scan [path]` | List the files OwnKey would analyze, honoring `.gitignore` and `.ownkeyignore`. |
| `ownkey apply [id]` | Apply one suggestion, or all pending ones with `--all`, optionally verified. |
| `ownkey undo [backup-id]` | Restore files from a backup created by `apply`. |
| `ownkey pr review` | Review a pull request: summary, walkthrough, inline comments. Add `--base origin/main` to preview locally. |
| `ownkey pr reply` | Answer an `@ownkey` comment (run by the GitHub Action). |
| `ownkey bench` | Measure review quality on seeded-bug cases with your model. |

<details>
<summary><strong>Full option reference</strong></summary>

#### `ownkey config`

| Option | Description |
|---|---|
| `--show` | Print the current configuration (keys are masked). |
| `--provider <name>` | `openai`, `anthropic`, `gemini`, or `ollama`. |
| `--api-key <key>` | Provider API key. Not needed for Ollama. |
| `--model <model>` | Any model available to your key or Ollama server. |
| `--endpoint <url>` | Ollama server URL, or an OpenAI-compatible base URL with `--provider openai`. |
| `--database-url <url>` | Optional Postgres connection string for shared history. |
| `--no-database` | Remove the database and use local storage only. |
| `--reset` | Clear known provider keys and reset configuration to defaults. |
| `--resume-reset` | Finish interrupted credential cleanup before changing provider or database settings. |
| `-y, --yes` | Skip confirmation prompts. |

When switching OpenAI-compatible endpoints, pass `--api-key` with the key for the new endpoint. OwnKey stores new OpenAI-compatible keys by endpoint. Keys from older versions continue to work with the existing configuration. After saving a versioned OpenAI, Gemini or Anthropic key, older CLIs see no active provider. Upgrade all clients before changing shared settings. A review rechecks the settings after reading a key and retries up to twice if the key changed. For rollback, restore a matching backup of the configuration and credentials.

A confirmed reset can replace malformed settings or a permission-denied `config.json` if the settings directory allows replacement. OwnKey saves defaults before deleting any credentials. Keys known only to the unreadable file may remain in the OS keychain.

Use the updated CLI to finish a reset before rolling back. New reset records store the authorized paths’ fingerprint and account identifiers together. Older CLIs report no pending reset when asked to resume one of these records. A fresh reset in an older CLI can still clear credentials, so upgrade every client sharing the settings directory first.

Resume through the same home path used to confirm the reset. OwnKey checks a fingerprint of the authorized keychain account prefixes before cleanup. If you changed paths, switch back to the original path. If that is impossible or an older reset has no fingerprint, review the current settings before confirming a fresh `ownkey config --reset`. A fresh reset clears the current setup. If cleanup fails, resolve the error and run `ownkey config --resume-reset`. Saving provider or database settings cancels the pending cleanup, protecting the new setup. When the OS keychain is unavailable or `OWNKEY_NO_KEYCHAIN=1` is set, reset clears file-backed credentials only. Resume with keychain access before configuring a new provider. If you reconfigure first, a later confirmed reset can still clean up the recorded accounts and will also clear your new setup.

OwnKey uses the physical settings directory to identify the home, including when accessed through a symlink. For keys saved through a symlink by older releases, use the original path to rotate or reset them. A local index in `~/.ownkey/native-accounts.json` records native account identifiers only. Reset targets individual accounts, including older provider names scoped to this home. Older versioned accounts missing from both settings and the index cannot be verified automatically. Check the OS keychain for obsolete `ownkey-cli` entries. Shared legacy entries are preserved and ignored after reset. Remove obsolete shared entries through the OS keychain after checking other installations.

#### `ownkey doctor [path]`

Run this before your first PR to see which files OwnKey would select and why others were skipped.

```bash
ownkey doctor
ownkey doctor --base origin/main
ownkey doctor --offline --staged --max-files 10 --format json
```

Doctor checks your configured provider and asks its model-list endpoint for metadata. It sends no code or generation prompt, posts no comments and skips the database. Use `--offline` to check local setup without contacting the provider. Listing a model does not guarantee generation access, available quota or GitHub permissions.

Doctor does not write log files or upgrade stored keys. OpenAI-compatible endpoints and Ollama endpoints with `OLLAMA_API_KEY` require HTTPS for diagnostics and reviews. Use the final endpoint URL directly. Authenticated requests reject redirects. Local Ollama still accepts HTTP when `OLLAMA_API_KEY` is unset.

Doctor validates the supported settings in `.ownkey.yml` or `.ownkey.yaml` and flags unrecognized settings. It uses the same Git scope as `review` (staged changes first, otherwise tracked changes against HEAD). Stage new files to include them. The preview shows selection before model context limits. If the file cap cuts coverage short, Doctor suggests a value for `--max-files`.

Exit code 1 means a check failed. Warnings, including an empty diff or a file cap, and intentionally skipped connectivity checks do not fail the command. For automation, inspect `checks`, `coverage.counts.overLimit` and `coverage.skipped` in JSON. Coverage is null when the preview cannot run.

#### `ownkey review [path]`

| Option | Description |
|---|---|
| `--staged` | Review only staged changes. Default: staged if any, otherwise uncommitted changes. |
| `--base <ref>` | Review everything since the merge base with this ref, such as `origin/main`. |
| `--severity <level>` | Minimum severity to report. |
| `--type <type>` | Only report this type. |
| `--format <format>` | `text` (default), `markdown`, `json`, or `sarif`. |
| `--output <file>` | Write the report to a file instead of stdout. |
| `--sarif-output <file>` | Also write a SARIF report. |
| `--markdown-output <file>` | Also write a Markdown report. |
| `--fail-on <level>` | Exit with code 1 when a confirmed finding is at or above this severity. |
| `--max-files <n>` | Maximum changed files to review. Default `25`. |

Exit codes: `0` success, `1` the `--fail-on` gate tripped, `2` the review could not run, `3` a gated review exceeded the file limit. Added and modified files take priority over deletions. Increase `--max-files` to cover the remaining files. Intentionally excluded paths do not count against the gate.

#### `ownkey bench`

| Option | Description |
|---|---|
| `--list` | List the cases and exit. |
| `--case <ids>` | Comma-separated case ids to run. Default: all. |
| `--model <model>` | Use this model for the run instead of the configured one. |
| `--format <format>` | `text` (default), `json`, or `markdown`. |
| `--output <file>` | Write the report to a file. |
| `--min-recall <ratio>` | Exit with code 1 when recall is below this ratio, from `0` to `1`. |

#### `ownkey scan [path]`

| Option | Description |
|---|---|
| `--max-file-size <size>` | Skip files larger than this. Default `500kb`. |
| `--ignore <patterns...>` | Additional ignore patterns. |

#### `ownkey suggest [path]`

| Option | Description |
|---|---|
| `--type <type>` | `bug`, `security`, `performance`, `refactor`, `style`, `architecture`, `test`, or `documentation`. |
| `--severity <level>` | Minimum severity: `critical`, `high`, `medium`, `low`, `info`. |
| `--max-files <n>` | Maximum files to analyze. Default `10`. |

#### `ownkey apply [id]`

| Option | Description |
|---|---|
| `--dry-run` | Show the diff without writing. |
| `--auto` | Apply without the confirmation prompt (for scripts and CI). |
| `--all` | Apply every pending suggestion for the project. |
| `--severity <level>` | With `--all`, only apply at or above this severity. |
| `--verify <command>` | Run this command after each apply; revert automatically if it fails. |
| `--project <path>` | Project the suggestions belong to. Default `.`. |
| `--force` | Apply matching hunks even if others do not match. |
| `--no-backup` | Skip the backup. Not recommended. |

#### `ownkey undo [backup-id]`

If bookkeeping fails after files are restored, undo exits with an error. Run `ownkey undo --list` to find backups marked **cleanup pending**. Retry with `ownkey undo <backup-id>` to finish cleanup without rewriting files. Older backups marked restored may appear once for reconciliation.

| Option | Description |
|---|---|
| `--last` | Undo the most recent apply. |
| `--list` | List recent applies. |
| `--all` | Undo all applies from today. |
| `--force` | Allow undo to overwrite later edits or remove edited files created by apply. Required for older backups without hashes. Save your work first. |
| `-y, --yes` | Skip the confirmation prompt. |

#### Global options

`--local-only`, `--verbose`, `--debug`, `--quiet`

</details>

## Providers

| Provider | Setup | Default model |
|---|---|---|
| OpenAI | `--provider openai --api-key <key>` | `gpt-6.1-sol` |
| Anthropic | `--provider anthropic --api-key <key>` | `claude-sonnet-5-5` |
| Google Gemini | `--provider gemini --api-key <key>` | `gemini-3.8-flash` |
| Ollama | `--provider ollama [--endpoint http://host:11434]` | `qwen2.5-coder:latest` |
| Ollama Cloud | `--provider ollama --endpoint https://ollama.com --model gpt-oss:120b`, with `OLLAMA_API_KEY` set | Set with `--model` |
| OpenAI-compatible | `--provider openai --endpoint <base-url> --api-key <key>` | Set with `--model` |

Defaults are mid-tier models chosen for review quality per dollar. Override with `--model`, for example `gpt-6-astra` or `claude-opus-5-5` for the deepest review. OwnKey sends each model the request shape it expects, including reasoning-era OpenAI models and Claude's adaptive thinking.

```bash
# Example: OpenRouter through the OpenAI-compatible endpoint
ownkey config --provider openai \
  --endpoint https://openrouter.ai/api/v1 \
  --api-key sk-or-... \
  --model anthropic/claude-sonnet-4.5
```

## How apply works

1. The suggestion's unified diff is parsed and matched against the current file. Small line-number drift is tolerated; hunks whose context does not match are rejected rather than guessed.
2. The diff is shown and you confirm (skipped with `--auto`, not available without a terminal unless `--auto` is set).
3. A backup of every affected file is written to `~/.ownkey/backups`.
4. Changes are written, preserving the file's line endings. New files proposed by the model are created.
5. With `--verify`, your command runs in the project. If it exits non-zero, OwnKey restores the backup. For files touched by the apply, it saves any differing regular-file contents under `~/.ownkey/backups/<backup-id>/verification/` before reverting. This includes concurrent edits. Changes outside the apply are left alone.
6. The suggestion is marked applied, so it cannot be applied twice by accident.

`ownkey undo` reverses step 4 exactly, including removing files that the apply created.

## Data and privacy

| Location | Contents |
|---|---|
| `~/.ownkey/config.json` | Provider, model, endpoint, and database settings. |
| OS keychain | API keys, by default. |
| `~/.ownkey/keys.enc` | AES-256-GCM encrypted key file, used when no keychain is available or `OWNKEY_NO_KEYCHAIN=1` is set. Encrypted with a random per-install secret in `~/.ownkey/master.key`; both files are readable only by you. |
| `~/.ownkey/storage/` | Suggestions, kept for 7 days and capped at 100 per project. |
| `~/.ownkey/backups/` | File backups created by `apply`. |

File-backed credential updates use a temporary file and an exclusive lock. The next writer can recover a lock when its owner marker identifies a local process that has exited. On Linux this requires a matching boot and PID namespace. Live, unknown and foreign owners keep their locks. Keep `keys.enc` and `master.key` together.

**Recovering a stale credential lock after an upgrade**

An older release can leave an empty `~/.ownkey/keys.enc.lock` directory or one containing an empty owner directory named `<host-hash>-<pid>-<nonce>`. If OwnKey cannot determine the host identity, the owner directory can instead be named `undefined-<pid>-<nonce>`. Both formats require the same checks. An unfamiliar marker alone does not prove that the writer has stopped.

1. Stop and verify all OwnKey writers sharing this settings directory, including other hosts, containers and CI jobs. Keep them stopped during recovery. If you cannot verify this, leave the lock in place.
2. Inspect the lock directory, including hidden entries. If it contains a single empty owner directory in either format above, remove only that empty directory. Stop if you find unexpected entries, links or files.
3. Remove the now-empty `keys.enc.lock` directory and retry the command. Use empty-directory removal only. Never recursively delete the lock or the settings directory.

OwnKey has no telemetry and no OwnKey-operated servers. The only network traffic is to the model provider you configured and, if you enabled it, your own database. With Ollama, analysis is fully local.

Exclude files from analysis with a `.ownkeyignore` file in the project root (same syntax as `.gitignore`). Common build output, dependencies, lockfiles, binaries, and `.env` are excluded by default.

## Optional database

For shared history across machines or a team, connect any Postgres database. Tables are created and migrated automatically on first use.

```bash
# Supabase: Project -> Connect -> Session pooler connection string
ownkey config --database-url "postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres"

# Return to local-only at any time
ownkey config --no-database
```

If the database is unreachable, OwnKey falls back to local storage and keeps working. `--supabase-url` is accepted as an alias for `--database-url`.

## Using OwnKey in scripts and CI

Every interactive step has a flag, and OwnKey never blocks waiting for input when there is no terminal.

```bash
export OWNKEY_NO_KEYCHAIN=1
ownkey config --provider openai --api-key "$OPENAI_API_KEY" --yes
ownkey review --base origin/main --format sarif --output ownkey.sarif --fail-on high
ownkey apply --all --severity high --auto --verify "npm test"
```

## Development

```bash
git clone https://github.com/ArpitK24/OwnKey.git
cd OwnKey
npm install
npm run build
npm test
```

The test suite runs every command end to end against a mock Ollama server, including `review` against real git repositories, plus unit tests for the diff engine, report formats, response parsing, and provider request shapes. Database tests are opt-in:

```bash
OWNKEY_TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/postgres npm test
```

## Contributing

Issues and pull requests are welcome. For a change in behavior, please open an issue first to discuss it. Before submitting, run `npm run build` and `npm test`.

Report bugs at [github.com/ArpitK24/OwnKey/issues](https://github.com/ArpitK24/OwnKey/issues).

## License

[MIT](LICENSE) &copy; 2026 OwnKey
