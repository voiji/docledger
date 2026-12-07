# docledger

AI agents write a lot of docs and comments. Some of it goes stale, some of it says the same thing
twice, and some of it says nothing. docledger is a review pass over that prose.

A model reads a change and reports three kinds of defect: untrue, duplicate and filler.
`skills/docledger/review.md` defines them. Then a small program checks the model's homework: every
finding must quote text that is really in the file and cite evidence that really exists. If it does
not, the finding is dropped. The program never calls a model.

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
the cost as JSON. After an answer the checker can read, the gate writes a receipt of the review.

Without `--base`, the gate uses `origin/HEAD`, the default branch of the remote. If that is not
set, it exits 2. The gate reviews what HEAD holds. If a tracked file differs from HEAD, staged or
not, it exits 2 before the model call. Commit or stash the work first. Untracked files are fine,
inside a submodule too. An edit behind `assume-unchanged` or `skip-worktree` counts. A sparse
checkout exits 2 with its own message, so review in a full checkout.

The gate's reader reads a snapshot: a detached worktree of HEAD in `docledger-snapshots` under
the common git directory. An edit to a tracked file during the model call does not reach it, but a
committed symlink that points out of the repository can. The gate removes the snapshot after the
call, also on an error, SIGINT, SIGTERM or SIGHUP. If a signal comes before the model call, the gate
removes the snapshot and its index file, and it stops before the model call. No hook runs on the
snapshot's checkout. An absolute path that the reader gives under the snapshot or the repository
is made relative to the repository.

At start, the gate removes each snapshot older than one hour, and it runs no `git worktree prune`.
A snapshot folder with no worktree record is removed as a plain folder. If `git worktree remove`
fails, for example on a locked worktree, the gate removes the folder and the one record that points
into it. The gate unlinks a symlink in place of a snapshot, and the folder it points to stays. A
snapshot whose name is dated in the future is never removed. A gate or `docledger-check --receipt`
can leave index files behind, `docledger-index-*` in the git directory. If such a file is older
than one hour, the gate removes it.

The gate checks again after the model call. If a tracked file changed or HEAD moved during the
call, it exits 2 and writes no receipt. Every git call runs without `GIT_DIFF_OPTS` and the
`GIT_*_PATHSPECS` variables, so they cannot change the diff that the reader reads or the hash. The
gate's diff does not detect renames. A renamed file reaches the reader as a new file, and every
line of it counts as added.
A flag takes its value as `--base REF` or `--base=REF`.

## Only the checker

The checker reads a reviewer's answer on standard input:

```sh
bun src/check.ts --repo . [--diff change.diff] [--dismissed FILE] [--json] < answer.json
```

Without `--diff`, every finding blocks and nothing is a warning. That is the sweep mode. `--json`
prints the result as JSON. With `--receipt --base REF`, the checker also writes a receipt of the
review of `REF...HEAD`. It then reads HEAD and refuses a dirty tree, as the gate does.
`--print-diff --base REF` prints the diff that it checks with. `skills/docledger/SKILL.md` names
the steps that use them.

## Verifying a receipt

A gate that runs on every push must not call a model. So the review runs once per change, through
the gate or the skill, and leaves a receipt in the git directory: `.git/docledger-receipt.json` in
a plain checkout. This command checks a change against its receipt, with no model call:

```sh
docledger-check --verify-receipt [--base REF] [--repo DIR] [--json]
```

`docledger-check` is the `bin` name of `src/check.ts` in `package.json`. `--base` defaults to the
base that the receipt records, but a gate must pass its own `--base`. The writer chose the base in
the receipt, and a narrower base reviews less of the change. The base is a branch other than the
current one, a tag, or a commit ID.

If `REF...HEAD` is still the change that the receipt records, the command checks the stored answer again against HEAD. It reads the files and
`.docledger-dismissed.jsonl` as committed, not the working tree. So a dismissal clears its finding
once it is committed, and uncommitted work cannot change the verdict. If the file on disk differs
from the committed one, a hint on standard error says so. The gate, `--receipt`,
`--verify-receipt` and `--print-diff` exit 2 on `--dismissed`, since a file on disk is not in HEAD.
A change to any other file makes the receipt stale. If an accepted item on a file in the diff now
fails the checks against HEAD, the receipt is stale too. For example, a rebase can move the
evidence of a finding. A committed dismissal of that item lifts it. A new review of the same HEAD
replaces the receipt.

An empty change exits 0 with "no change", receipt or not. With `--base` given, this holds even
for a receipt that cannot be read.

## Exit codes

The gate and the checker use the same codes:

| Code | Meaning |
|---|---|
| 0 | Nothing blocks. There can be warnings. With `--verify-receipt`, also: the change is empty. |
| 1 | At least one finding blocks. With `--verify-receipt`, also: there is no receipt, or it is stale. The message says which and names the command to run. |
| 2 | It cannot run, or it cannot read the answer, the receipt or the dismissals file. A receipt of an unknown format version also exits 2. So do a base that moves with HEAD, an unknown flag and a flag with no value. In the gate or with `--receipt`, so does a dirty tree or a sparse checkout. In the gate, so does a change to a tracked file or to HEAD during the model call. So does `--dismissed` in the gate, with `--receipt`, with `--verify-receipt` or with `--print-diff`. |

## Dismissing a finding

The model is sometimes wrong. When it is, copy the finding's `dismiss:` line into
`.docledger-dismissed.jsonl` at the root of the repository under review, write the reason, and
commit the file. Git keeps the record. Promise 6 in `GOAL.md` says how long a dismissal holds.
