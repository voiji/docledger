# docledger: instructions for any agent working here

Read `GOAL.md` first, every session. It is the contract: the goal in the owner's words, the
promises the program enforces, what it does not promise, and the rules R1 to R6.

Before you propose a change, name the promise in `GOAL.md` that it serves. If it serves none, do
not build it. This repository holds itself to its own goal: lean, correct and meaningful text and
code, nothing else.

## Commands

```sh
bun install
bun test
bun run typecheck
```

`README.md` says how to run the gate and the checker.

A change to `skills/docledger/review.md` changes what the gate blocks. Say so in the commit message.
