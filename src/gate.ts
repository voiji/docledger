#!/usr/bin/env bun
/**
 * docledger's gate for a change that goes through CI or a merge: it reviews BASE...HEAD with the
 * `claude` command line and the one review prompt, then holds the answer to the checker.
 *
 * README.md says how to run it and what each exit code means.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { addedLines, changedFiles, changeDiff, changeRange, checked, DISMISSED_FILE, git as gitIn, parseAnswer, printResult, readDismissed } from "./check";

const fail = (msg: string): never => { process.stderr.write(`docledger: ${msg}\n`); process.exit(2); };
const must = <T>(f: () => T): T => { try { return f(); } catch (e) { return fail((e as Error).message); } };

const o = must(() => parseArgs({ args: process.argv.slice(2), strict: true, allowPositionals: false, options: { base: { type: "string" }, model: { type: "string" }, json: { type: "boolean" } } }).values);
const repo = resolve(must(() => gitIn(process.cwd(), "rev-parse", "--show-toplevel")).trim());
// Without --base, the base is the remote's default branch.
const base = o.base ?? must(() => { try { return gitIn(repo, "symbolic-ref", "-q", "refs/remotes/origin/HEAD").trim(); } catch { throw new Error("no --base, and origin/HEAD is not set. Pass --base, or run `git remote set-head origin --auto`"); } });
const c = must(() => changeRange(repo, base));
const diff = must(() => changeDiff(repo, c.mergeBase, c.head));
if (!diff.trim()) { console.log("docledger: no change"); process.exit(0); }

// The diff goes under the git directory, where git does not track it.
const diffFile = join(must(() => gitIn(repo, "rev-parse", "--absolute-git-dir")).trim(), "docledger.diff");
writeFileSync(diffFile, diff);
const files = must(() => changedFiles(repo, c.mergeBase, c.head));
const prompt = readFileSync(join(import.meta.dir, "..", "skills", "docledger", "review.md"), "utf8");
const input = JSON.stringify({ repo, diff: diffFile, files });

// The reader gets the three read-only tools and nothing else: no command tools, no user or project
// settings, hooks or MCP servers. The diff's folder is added because a worktree's git dir is outside it.
const cmd = [
  "claude", "-p", "--output-format", "json", "--restricted", "--strict-mcp-config",
  "--tools", "Read,Grep,Glob", "--allowedTools", "Read,Grep,Glob", "--add-dir", dirname(diffFile),
  ...(o.model ? ["--model", o.model] : []),
];
let stdout = "";
let stderr = "";
let exitCode = 0;
try {
  const child = Bun.spawn(cmd, { cwd: repo, stdin: Buffer.from(`${prompt}\n\n## This change\n\n${input}\n`), stdout: "pipe", stderr: "pipe" });
  [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
} catch (e) {
  fail(`claude did not run: ${(e as Error).message}`);
}
if (exitCode !== 0) fail(`claude exited ${exitCode}: ${stderr.trim().slice(0, 500)}`);

let result = "";
let cost: number | undefined;
try { const out = JSON.parse(stdout); result = String(out.result ?? ""); cost = out.total_cost_usd; } catch { fail("claude did not return JSON"); }
const withResult = <T>(f: () => T): T => must(() => { try { return f(); } catch (e) { throw new Error(`${(e as Error).message}: ${result.slice(0, 300)}`); } });
const answer = withResult(() => parseAnswer(result));
const dismissed = must(() => readDismissed(join(repo, DISMISSED_FILE)));
const r = withResult(() => checked(repo, answer, { added: addedLines(diff), dismissed }));

const code = printResult(r, o.json ?? false, { cost: cost ?? null });
if (!o.json && cost !== undefined) console.log(`cost: $${cost.toFixed(2)}`);
// An exit code, not process.exit: a large report on a pipe drains before the process ends.
process.exitCode = code;
