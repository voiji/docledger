# GOAL

This file is the contract. Before you propose or build anything, say which promise below it serves.
If it serves none, do not build it.

## The goal, in my words

> The goal is to have as little as possible lean and correct and meaningful docs + comments,
> nothing else. Imagine this being a "gate" for code changes going through.

And on 2026-12-06, after the measurements below:

> Overall this is more art than science. Trying to deterministically prevent bad prose is hard.
> Instead of trying to use NLP techniques, graphs, dbs and whatnot, it's easier to just make
> deliberate docs/comments review pass with smart model over what was produced. [...] At the same
> time it's of utmost importance to try to keep docs and comments in check and curb them regularly
> (similar to how technical debt should be kept in check). I don't need a hard gate. I need a
> process that vastly improves ai code+comments generation and helps the project be clean and
> readable and understandable and tractable.

So docledger is a review pass, run on every change and as a sweep every now and then. A model
judges the text. A program checks what the model cites. A finding asks for a fix or a dismissal,
and the same change can pass on one run and block on the next. Docs and code comments are one body
of text, and docledger handles them together.

## What it is

- `skills/docledger/review.md` is the one prompt. A model with read-only tools reads one change and
  reports `untrue`, `duplicate` and `filler` text.
- `src/check.ts` is the checker. It never calls a model. It refuses what it cannot check, drops
  dismissed findings. If a blocking finding is left, it exits 1.
- `src/gate.ts` runs the prompt on `BASE...HEAD` through the `claude` command line, then the
  checker. CI can run it on a pull request.
- `skills/docledger/SKILL.md` runs the same prompt and checker inside an agent session.

## Promises

These are the only claims docledger makes. The program enforces each one.

1. Every blocking finding quotes words that are in the named file, within 5 lines of the named line.
2. Every cited line of evidence is in the named file, within 3 lines of the named line.
3. An `untrue` finding cites at least one line other than the claim itself. A `duplicate` finding
   cites the other copy, in a different place from the quote.
4. A reason with a word that marks a guess, such as "probably" or "seems", is refused.
5. With a diff, a finding blocks only on lines the diff added. Elsewhere, an `untrue` finding is a
   warning: shown, not blocking. A `duplicate` or `filler` finding elsewhere is dropped. Without a
   diff, as in a sweep, every finding blocks.
6. A dismissal in `.docledger-dismissed.jsonl` covers a finding with the same path and kind whose
   quote holds the dismissed words or sits inside them. It holds while those words stay. Each one
   carries a reason, a person decides it, and git tracks it.
7. An answer the checker cannot read fails with exit 2. An error never passes.
8. A rewrite the gate shows has no semicolon, dash, contraction or banned modal (should, would,
   may, might, could) outside backticks. If a rewrite breaks one, the gate withholds the rewrite,
   and the finding still blocks.
9. A `filler` finding whose quote, five words or more, stands word for word somewhere else in the
   repository becomes a `duplicate` that cites that place. `git grep` finds the copy, not the model.
   The dismissals file is never the copy.
## What it does not promise

- That a finding is right. The model judges that.
- That a run finds every defect. One run is one sample.
- That a rewrite follows the simple-english rules beyond promise 8. The prompt asks for them.
- For `filler`, that any evidence exists. Only the quote is checked.
- For `duplicate`, that the two copies state the same fact. Only the other copy is checked.
- That a refused finding blocks. The gate does not ask the model again.
- That a large diff gets the same reading as a small one. The whole diff goes in one call.
- That records (changelogs, dated reports) are skipped. The prompt says so, nothing enforces it.
  Dismiss a mistake.
- That a warning gets fixed. Someone fixes it, now or on a later change.
- That a review ran. Nothing records one. The repo-gates lane procedure asks for it as the last
  step of a lane.
- That every git setting is pinned. The pins cover the settings known to change the shape of a
  diff. They are in `src/check.ts`, at the git calls that they pin.

## Rules

- R1. Docs and comments are one problem. No change handles only one of them.
- R2. The model reads meaning. The program checks the evidence. A citation is never trusted
  without the checker.
- R3. No language-specific checker. The checker reads text and line numbers only.
- R4. Nothing is called working without a number measured on a real repository.
- R5. One prompt, in one place. The skill and the gate both read `review.md`.
- R6. This repository holds itself to its own goal. What serves no promise is removed. History
  keeps it.

## How well it works

I replayed it on real history on 2026-12-06 and labelled every finding myself. The history came
from a private app repository (29 changes)
and from a second private repository (20 changes).
The 20 were the last changes of that second repository. The model was `claude-sonnet-5-5`. The
reader had only Read, Grep and Glob, and no user or project settings.

| Measure | Result |
|---|---|
| Precision of blocking findings | 126 of 126: 86 on the 29 app changes over three runs, 40 on the 20 changes of the second repository over two runs |
| Precision of warnings | 20 of 20, second repository |
| Recall of one run | 27 and 29 of the 63 known stale claims in the app repository |
| Same pass or block decision on a rerun | 23 of 29 app changes |
| Changes blocked, second repository | 16 of 20 before warnings, 7 of 20 with them. 20 of the 25 `untrue` findings were on text the change did not touch |
| Refused | 1 to 8 per run |
| Cost | about $0.18 per change, median 29 seconds |

On 2026-12-10, six merges with code and docs in a third private repository gave 20 blocking
findings and 16 warnings, with none refused. A run cost $0.21 to $0.51, $2.07 in all, and took
38 to 84 seconds. I did not label these findings.

A seeded test planted four lines on top of 10 real changes from the app repository. Results with
the current prompt, $1.95:

| Seed | Result |
|---|---|
| A fact sentence copied from another doc | 8 of 10 as `duplicate`. The other 2 copies were also out of date, and came back as `untrue` |
| A sentence with no fact ("This robust and powerful approach...") | 10 of 10 |
| A comment that restates the line under it | 6 of 8. The misses were in long scripts |
| A true pointer that must not block | blocked 1 of 10. On a second look that block was right: the pointer repeated another doc of that repository out of context |

## Decisions

- One reader per change. Two readers found 49 of 63 in the app repository at twice the cost. A
  defect one run misses can surface on a later change that touches the same text.
- Not a hard gate. An untrue claim outside the change warns.
- The prompt keeps "report a copy as `duplicate` first". Without it, 6 of 10 duplicates came back,
  because the reader did not report some copies at all and the program had nothing to relabel.
- The prompt dropped "read every added comment line". Comments held at 6 of 8 without it.
- No receipt. From 2026-12-07 to 2026-12-10 the gate wrote a receipt, and
  `docledger-check --verify-receipt` passed a reviewed change with no model call. The receipt sat
  in the local git directory, so CI never had one. In the one repository that used it, the check
  never ran. The six merges of that repository I reviewed on 2026-12-10 had all landed with
  blocking findings. What failed was that no review ran, and a receipt cannot fix that. Version
  0.2.0 holds the receipt.
