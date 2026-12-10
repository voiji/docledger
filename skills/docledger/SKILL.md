---
name: docledger
description: Use after a code change, before you say the work is done, or when asked to review a diff, PR, commit or named docs. Finds docs and code comments that are untrue, duplicated or filler. Each finding on the change blocks it until it is fixed or dismissed. An untrue claim in untouched text is a warning. "check the docs", "are the docs still right", "clean up the comments", "sprawdź dokumentację".
---

# docledger

The procedure that the reader follows is in `review.md`, next to this file. What the checker
promises is in `GOAL.md` at the plugin root. Do not restate either.

## 1. Get the change

Use what the request names. Otherwise, write the diff of the uncommitted work to a file under the
git directory, which the reviewer can read and git does not track:

```sh
d="$(git rev-parse --git-dir)/docledger.diff"
git -c core.quotePath=false diff --no-color --src-prefix=a/ --dst-prefix=b/ HEAD > "$d"
git ls-files --others --exclude-standard -z | xargs -0 -I{} git -c core.quotePath=false diff --no-color --no-index --src-prefix=a/ --dst-prefix=b/ /dev/null {} >> "$d"
```

For a committed branch, let the checker write the diff, with the same git settings as the gate:

```sh
bun <this skill's directory>/../../src/check.ts --repo . --print-diff --base <base> > "$d"
```

For a sweep of named documents, use no diff.

## 2. Review it with a fresh reader

The author of a change is a bad reader of its docs. If you can start a subagent, give it `review.md`,
the input object it describes and read-only tools. Give it nothing else from your session. If you
cannot start one, follow `review.md` yourself, and work from the files, not from your memory of the
change.

Save its answer, one JSON object, to `"$(git rev-parse --git-dir)/docledger.answer.json"`.

## 3. Check the answer

```sh
bun <this skill's directory>/../../src/check.ts --repo . --diff "$d" < "$(git rev-parse --git-dir)/docledger.answer.json"
```

Leave out `--diff` for a sweep. `README.md` at the plugin root lists the exit codes.

If the checker refuses an item, it prints the reasons on standard error. Give the reasons to the
reader once, and check its corrected items again. Drop an item that is refused twice.

## 4. Act on the findings

Show the findings as the checker prints them. Then, for each one:

- If the finding is right, apply the rewrite. An empty rewrite means delete the text. Do this only
  when the person asked you to fix the docs. Otherwise, propose it.
- If the finding is wrong, the person dismisses it. Add the `dismiss:` line that the checker
  printed to `.docledger-dismissed.jsonl` at the repository root, with a reason. Commit that file.

Do not dismiss a finding on your own judgment. A dismissal is the person's decision.

Show each warning too. A warning is an untrue claim in text that the change did not touch. Propose
its fix as a separate commit. It does not block the change.
