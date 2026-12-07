#!/usr/bin/env bun
/**
 * docledger's gate for a change that goes through CI or a merge: it reviews BASE...HEAD with the
 * `claude` command line and the one review prompt, then holds the answer to the checker. After an
 * answer that the checker can read, it writes the receipt that `docledger-check --verify-receipt` reads.
 *
 * README.md says how to run it and what each exit code means.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Subprocess } from "bun";
import { addSnapshot, assertCommitted, DirtyTreeError, relativePaths, rootForms, changeDiff, changedFiles, checkAt, dismissedAt, git as gitIn, newSnapshotPath, NO_DISMISSED_FILE, parseAnswer, printResult, pruneIndexFiles, pruneSnapshots, removeSnapshot, stamp, writeReceipt } from "./check";

const fail = (msg: string): never => { process.stderr.write(`docledger: ${msg}\n`); process.exit(2); };
const must = <T>(f: () => T): T => { try { return f(); } catch (e) { return fail((e as Error).message); } };

const o = must(() => parseArgs({ args: process.argv.slice(2), strict: true, allowPositionals: false, options: { base: { type: "string" }, model: { type: "string" }, dismissed: { type: "string" }, json: { type: "boolean" } } }).values);
if (o.dismissed !== undefined) fail(NO_DISMISSED_FILE);

// The handlers go in before any git call that leaves a file behind: the snapshot, or the index
// file of `assertCommitted`. A signal with no handler ends the gate at once, and those files would
// stay. With a handler, a signal during a git call waits for the call to return. The snapshot goes
// on exit, after the call, and after a signal, which exits.
let snapshot: { repo: string; path: string } | undefined;
const cleanup = () => { const s = snapshot; snapshot = undefined; if (s) removeSnapshot(s.repo, s.path); };
process.on("exit", cleanup);
let child: Subprocess<Uint8Array, "pipe", "pipe"> | undefined;
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) process.on(signal, () => { child?.kill(); process.exit(code); });

const repo = resolve(must(() => gitIn(process.cwd(), "rev-parse", "--show-toplevel")).trim());
// A gate that crashed can leave a snapshot or an index file behind. One older than an hour belongs to no running gate.
must(() => { pruneSnapshots(repo); pruneIndexFiles(repo); });
// The reader must read what HEAD holds, since the receipt names HEAD.
must(() => assertCommitted(repo));
// Without --base, the base is the remote's default branch.
const base = o.base ?? must(() => { try { return gitIn(repo, "symbolic-ref", "-q", "refs/remotes/origin/HEAD").trim(); } catch { throw new Error("no --base, and origin/HEAD is not set. Pass --base, or run `git remote set-head origin --auto`"); } });
// The change is pinned to commit IDs before the review: the receipt names what the reader read.
const s = must(() => stamp(repo, base));
const diff = must(() => changeDiff(repo, s.mergeBase, s.head));
if (!diff.trim()) { console.log("docledger: no change"); process.exit(0); }

// The diff goes under the git directory: inside the repository the reviewer reads, never tracked.
const diffFile = join(must(() => gitIn(repo, "rev-parse", "--absolute-git-dir")).trim(), "docledger.diff");
writeFileSync(diffFile, diff);
const files = must(() => changedFiles(repo, s));
const prompt = readFileSync(join(import.meta.dir, "..", "skills", "docledger", "review.md"), "utf8");

// The reader reads a snapshot of the stamped HEAD, not the working tree, so an edit during the model
// call cannot reach it. Its path is kept before the checkout, so a checkout cut short is removed too.
const snapshotPath = must(() => newSnapshotPath(repo));
snapshot = { repo, path: snapshotPath };
must(() => addSnapshot(repo, snapshotPath, s.head));
// The forms of the snapshot and of the repository, taken while the snapshot exists. A reader can
// give an absolute path under either one, and the answer is made relative to the repository.
const roots = [...rootForms(snapshotPath), ...rootForms(repo)];
// review.md asks for paths relative to `repo`. The input repeats it, since the reader reads the snapshot.
const input = JSON.stringify({ repo: snapshotPath, diff: diffFile, files, paths: "Give every path relative to repo, as files does, for example README.md. Not as an absolute path." });

// The code above runs without a break, so a signal that came during it is handled only now, before the model call.
await new Promise((r) => setImmediate(r));

// The reader gets the three read-only tools and nothing else: no command tools, no user or project
// settings, hooks or MCP servers. The diff's folder is added because the git dir is outside the snapshot.
const cmd = [
  "claude", "-p", "--output-format", "json", "--restricted", "--strict-mcp-config",
  "--tools", "Read,Grep,Glob", "--allowedTools", "Read,Grep,Glob", "--add-dir", dirname(diffFile),
  ...(o.model ? ["--model", o.model] : []),
];
let stdout = "";
let stderr = "";
let exitCode = 0;
try {
  child = Bun.spawn(cmd, { cwd: snapshotPath, stdin: Buffer.from(`${prompt}\n\n## This change\n\n${input}\n`), stdout: "pipe", stderr: "pipe" });
  [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
} catch (e) {
  fail(`claude did not run: ${(e as Error).message}`);
} finally {
  cleanup();
}
if (exitCode !== 0) fail(`claude exited ${exitCode}: ${stderr.trim().slice(0, 500)}`);
// The tree and HEAD can change during the model call. Then the reader read other text than the
// receipt would name, so no receipt is written. The message names what changed.
const DURING = { changed: "a tracked file changed during the review", hidden: "after the review, a file outside the sparse checkout, or marked skip-worktree, differs from HEAD" };
must(() => { try { assertCommitted(repo); } catch (e) { throw e instanceof DirtyTreeError ? new Error(`${DURING[e.reason]}. ${e.message}`) : e; } });
const headNow = must(() => gitIn(repo, "rev-parse", "--verify", "HEAD^{commit}")).trim();
if (headNow !== s.head) fail(`HEAD moved during the review, from ${s.head.slice(0, 12)} to ${headNow.slice(0, 12)}. Run the gate again`);

let result = "";
let cost: number | undefined;
try { const out = JSON.parse(stdout); result = String(out.result ?? ""); cost = out.total_cost_usd; } catch { fail("claude did not return JSON"); }
const withResult = <T>(f: () => T): T => must(() => { try { return f(); } catch (e) { throw new Error(`${(e as Error).message}: ${result.slice(0, 300)}`); } });
// The receipt stores the answer with relative paths, so verify reads it without the snapshot.
const answer = withResult(() => relativePaths(parseAnswer(result), roots));
const dismissed = must(() => dismissedAt(repo, s.head));
const r = withResult(() => checkAt(repo, s, answer, dismissed));
must(() => writeReceipt(repo, s, answer, r));

const code = printResult(r, o.json ?? false, { cost: cost ?? null });
if (!o.json && cost !== undefined) console.log(`cost: $${cost.toFixed(2)}`);
// An exit code, not process.exit: a large report on a pipe drains before the process ends.
process.exitCode = code;
