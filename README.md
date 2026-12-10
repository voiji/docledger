# docledger

AI agents write a lot of docs and comments. Some of it goes stale, some of it says the same thing
twice, and some of it says nothing. docledger is a review pass over that prose.

A model reads a change and reports three kinds of defect: untrue, duplicate and filler.
`skills/docledger/review.md` defines them. Then a small program checks the model's homework: every
finding must quote text that is really in the file. An `untrue` or `duplicate` finding must also
cite evidence, and every line it cites must really exist. If not, the finding is dropped. The program never calls a model.

`GOAL.md` is the contract: what docledger promises, what it does not, and how well it did so far.

## Install

The source is at https://github.com/voiji/docledger. You can install docledger in three ways.

### The Claude Code plugin

The plugin installs the `docledger` skill. In Claude Code, add the marketplace of the repository,
then install the plugin from it:

```text
/plugin marketplace add voiji/docledger
/plugin install docledger@voiji
```

On Claude Code 2.1.275 or later, one command does both steps:

```text
/plugin install docledger --marketplace voiji/docledger
```

### The npm package

The package holds the checker, the gate, the skill and the review prompt. Add it to the repository
under review:

```sh
bun add --dev docledger
```

`npm install --save-dev docledger` also works. Then run a command with `bunx docledger-gate` or
`bunx docledger-check` from that repository.

### The commands from a clone

```sh
git clone https://github.com/voiji/docledger.git
cd docledger
bun install
bun link
```

`bun link` puts `docledger-check` and `docledger-gate` in the `bin` folder of Bun, by default
`~/.bun/bin`. If that folder is on your PATH, you can run both commands from any repository.

### Bun is required

Each command is a TypeScript file that starts with `#!/usr/bin/env bun`. docledger needs Bun 1.4.4
or later. If `bun` is not on the PATH, a command stops with `env: bun: No such file or directory`
and exit code 127. Node does not run the commands. Node 24 refuses to strip the types of a file
under `node_modules`.

## How I use it

It is not a hard gate. A model judges prose, and one run can miss what the next run finds. So I
treat it like technical debt, something to keep in check all the time:

1. Run it on every change, before the change is called done. The agent that wrote the code runs it
   on its own docs and comments.
2. Fix each blocking finding, or dismiss it with a reason.
3. An untrue claim in text the change did not touch is a warning. Fix it now or on a later change.
4. Every now and then, sweep the docs: run it on named documents, with no diff.

## In an agent session

The plugin installs the `docledger` skill. The skill takes the diff, has a fresh reader follow
`review.md`, runs the checker on the answer, and shows what blocks.

## In CI

You need `bun`, `git` and the `claude` command line, signed in. Run the gate from inside the
repository under review, for example as a check on a pull request:

```sh
bun /path/to/docledger/src/gate.ts [--base REF] [--model MODEL] [--json]
```

It prints each finding with its evidence, a rewrite and a dismissal line, then the warnings, then
what the model call cost. An empty rewrite means: delete the text. `--json` prints the result and
the cost as JSON. A flag takes its value as `--base REF` or `--base=REF`.

Without `--base`, the gate uses `origin/HEAD`, the default branch of the remote. If that is not
set, it exits 2. The gate reviews the diff `BASE...HEAD`, and the reader and the checker read the
working tree. So commit the work first. The gate's diff does not detect renames. A renamed file
reaches the reader as a new file, and every line of it counts as added.

## Only the checker

The checker reads a reviewer's answer on standard input:

```sh
bun src/check.ts --repo . [--diff change.diff] [--dismissed FILE] [--json] < answer.json
```

Without `--diff`, every finding blocks and nothing is a warning. That is the sweep mode. `--json`
prints the result as JSON. `--print-diff --base REF` prints the diff of `REF...HEAD` with the same
git settings as the gate. `skills/docledger/SKILL.md` names the steps that use it. The `bin` name
of `src/check.ts` in `package.json` is `docledger-check`.

## Exit codes

The gate and the checker use the same codes:

| Code | Meaning |
|---|---|
| 0 | Nothing blocks. There can be warnings. |
| 1 | At least one finding blocks. |
| 2 | It cannot run, or it cannot read the answer or the dismissals file. So do an unknown flag and a flag with no value. |

## Dismissing a finding

The model is sometimes wrong. When it is, copy the finding's `dismiss:` line into
`.docledger-dismissed.jsonl` at the root of the repository under review, write the reason, and
commit the file. Git keeps the record. Promise 6 in `GOAL.md` says how long a dismissal holds.
