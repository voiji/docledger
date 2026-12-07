#!/usr/bin/env bun
/**
 * docledger's checker. It holds a reviewer's findings to what a program can check, drops the ones
 * the repository dismissed, and exits 1 when any blocking finding is left. An untrue claim in text
 * that the change did not touch is a warning: it is shown and does not block. It never calls a model. GOAL.md says what each check promises. README.md says how to run it.
 *
 * It also writes and verifies the receipt of a review, so that a gate can pass a reviewed change
 * without a model call.
 */
import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const KINDS = ["untrue", "duplicate", "filler"] as const;
/** The dismissals file, at the root of the repository under review. */
export const DISMISSED_FILE = ".docledger-dismissed.jsonl";
export type Kind = (typeof KINDS)[number];
export type Evidence = { path: string; line: number; text: string };
/** `rewriteWithheld` holds why the reader's rewrite broke the simple-english rules; the finding still blocks, without a rewrite. */
export type Finding = { kind: Kind; path: string; line: number; quote: string; evidence: Evidence[]; why: string; rewrite: string; rewriteWithheld?: string[] };
export type Refused = { item: unknown; errors: string[] };
export type Dismissal = { path: string; quote: string; kind: Kind; reason: string };
/** `findings` block. `warnings` are untrue claims in text that the diff did not add: shown, and they do not block. */
export type Result = { findings: Finding[]; warnings: Finding[]; refused: Refused[]; outsideChange: number; dismissed: number };

/** Words that mark a guess. A reason that needs one has not finished looking. */
export const HEDGES = /\b(probably|likely|unlikely|almost certainly|presumably|seems?|seemingly|appears? to|apparently|might|may|maybe|perhaps|suggests?|i assume|assum(?:e|ing)|i think|i believe|plausibl[ey]|possibly|most likely)\b/i;

/** The simple-english rules a program can apply to a rewrite: each pattern, and what to write instead. Text inside backticks is code and is skipped. */
const REWRITE_RULES: [RegExp, string][] = [
  [/;/, "a semicolon; write two sentences"],
  [/—|–| -- /, "a dash; write two sentences, or name the relation"],
  [/\b(should|would|may|might|could)\b/i, "a banned modal; use can, will or must"],
  [/\b\w+n['’]t\b|\b\w+['’](re|ve|ll|d)\b|\b(it|that|there|what|here|he|she|let)['’]s\b|\bI['’]m\b/i, "a contraction; write the words out"],
];

/** The simple-english errors in one rewrite. */
export function rewriteErrors(rewrite: string): string[] {
  const prose = rewrite.replace(/`[^`]*`/g, " ");
  return REWRITE_RULES.flatMap(([re, what]) => { const m = re.exec(prose); return m ? [`rewrite: "${m[0].trim()}" is ${what}`] : []; });
}

const QUOTE_SLACK = 5;
const EVIDENCE_SLACK = 3;

/** Emphasis and code marks gone, but not the `_` or `*` inside a word (`foo_bar` is not `foobar`). */
const strip = (s: string) => s.replace(/`|(?<!\w)[*_]+|[*_]+(?!\w)/g, "");

/** Matching form of one line: a leading comment marker and a trailing comment closer dropped, so a claim wrapped over comment lines reads as one sentence. */
const matchForm = (l: string) => strip(l.replace(/^\s*(?:<!--|\/\*+|\/\/+|#+|--|\*+(?!\/))\s?/, "").replace(/\s*(?:\*\/|-->)\s*$/, "")).replace(/\s+/g, " ").trim();

/** The one normal form of a quote: what locating matches with, and what keys a dismissal. */
export const matchKey = (quote: string) => quote.split("\n").map(matchForm).join(" ").replace(/\s+/g, " ").trim();

/**
 * The repo-relative path `p` names, or null when it leaves the repository (`..`, an absolute path
 * elsewhere, a symlink out). With `lexical`, symlinks on disk are not followed: the path names a file of a commit.
 */
export function canonPath(repo: string, p: string, lexical = false): string | null {
  let root: string;
  try { root = realpathSync(repo); } catch { return null; }
  let full = resolve(root, p);
  if (!lexical) try { full = realpathSync(full); } catch { /* not there: the caller says so */ }
  return full === root || full.startsWith(root + sep) ? relative(root, full) : null;
}

/** The lines of a file in the working tree, or in commit `rev` when it is given. Null when there is no such file. */
function readLines(repo: string, rel: string, rev?: string): string[] | null {
  if (rev !== undefined) {
    const r = spawnGit(repo, ["cat-file", "blob", `${rev}:${rel}`]);
    return r.exitCode === 0 ? r.stdout.toString().split("\n") : null;
  }
  try { const full = join(repo, rel); return statSync(full).isFile() ? readFileSync(full, "utf8").split("\n") : null; } catch { return null; }
}

/** `[first, last]` lines (1-based) of every place the quote stands in the file, in file order. A quote may wrap over lines. */
function quoteSpans(lines: string[], quote: string): [number, number][] {
  const want = matchKey(quote);
  if (want.length < 3) return [];
  let text = "";
  const starts: number[] = [];
  for (const l of lines) { starts.push(text.length); text += matchForm(l) + " "; }
  const lineAt = (at: number) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m]! <= at) lo = m; else hi = m - 1; } return lo + 1; };
  const out: [number, number][] = [];
  for (let at = text.indexOf(want); at >= 0; at = text.indexOf(want, at + 1)) out.push([lineAt(at), lineAt(at + want.length - 1)]);
  return out;
}

/** The span of the quote nearest to `line`, within QUOTE_SLACK lines of it; null if it is not there. */
export function locateQuote(lines: string[], line: number, quote: string): [number, number] | null {
  let best: [number, number] | null = null;
  for (const s of quoteSpans(lines, quote)) {
    if (Math.abs(s[0] - line) > QUOTE_SLACK) continue;
    if (best === null || Math.abs(s[0] - line) < Math.abs(best[0] - line)) best = s;
  }
  return best;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** One cited line must be in that file, within a few lines of where it is said to be. On success, the line (1-based) where the text stands. */
function checkEvidence(repo: string, e: Evidence, rev?: string): { line: number } | { error: string } {
  const lines = readLines(repo, e.path, rev);
  if (!lines) return { error: `evidence ${e.path}:${e.line}: no such file in the repository` };
  const want = norm(e.text);
  if (want.length < 3) return { error: `evidence ${e.path}:${e.line}: text is empty` };
  let best = -1;
  for (let i = Math.max(0, e.line - 1 - EVIDENCE_SLACK); i < Math.min(lines.length, e.line + EVIDENCE_SLACK); i++) {
    if (norm(lines[i]!).includes(want) && (best < 0 || Math.abs(i + 1 - e.line) < Math.abs(best - e.line))) best = i + 1;
  }
  return best > 0 ? { line: best } : { error: `evidence ${e.path}:${e.line}: that text is not on that line (or within ${EVIDENCE_SLACK} lines of it): "${want.slice(0, 80)}"` };
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** A path as a patch header prints it. Git C-quotes a name that holds `"`, `\` or a control character, and ends a name that holds a space with a tab. */
export function gitPath(s: string): string {
  if (s.endsWith("\t")) s = s.slice(0, -1);
  if (!(s.length > 1 && s.startsWith('"') && s.endsWith('"'))) return s;
  const src = Buffer.from(s.slice(1, -1), "utf8");
  const out: number[] = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== 92) { out.push(src[i]!); continue; }
    const oct = src.subarray(i + 1, i + 4).toString("latin1");
    if (/^[0-7]{3}$/.test(oct)) { out.push(parseInt(oct, 8)); i += 3; } else { out.push(C_ESCAPES[String.fromCharCode(src[i + 1]!)] ?? src[i + 1]!); i++; }
  }
  return Buffer.from(out).toString("utf8");
}

/** New-side line numbers of the lines each file gained in a unified diff with `a/` and `b/` prefixes, by repo-relative path. */
export function addedLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let cur: Set<number> | null = null;
  let inHeader = false;
  let n = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff ")) { inHeader = true; cur = null; continue; }
    if (inHeader && l.startsWith("+++ ")) {
      const p = gitPath(l.slice(4));
      if (p === "/dev/null") { cur = null; continue; }
      const path = p.replace(/^b\//, "");
      cur = out.get(path) ?? new Set<number>();
      out.set(path, cur);
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { inHeader = false; n = Number(h[1]); continue; }
    if (inHeader || !cur) continue;
    // An empty line is a context line that `diff.suppressBlankEmpty` printed without its space.
    if (l.startsWith("+")) { cur.add(n); n++; } else if (l.startsWith(" ") || l === "") n++;
  }
  return out;
}

/**
 * Another place in the repository where the quote stands word for word, or null. `git grep` finds the
 * files that hold the quote's longest word; each candidate is then matched in full, line wraps and
 * emphasis marks aside. A quote under five words is too short to call a copy. No git: no copy found.
 * With `rev`, it searches that commit.
 */
export function findCopy(repo: string, path: string, span: [number, number], quote: string, rev?: string): Evidence | null {
  const words = matchKey(quote).split(" ");
  if (words.length < 5) return null;
  const longest = words.map((w) => w.replace(/[^\p{L}\p{N}_-]/gu, "")).sort((a, b) => b.length - a.length)[0]!;
  if (longest.length < 4) return null;
  const r = spawnGit(repo, ["grep", "--no-color", "-z", "-F", "-l", "-e", longest, ...(rev === undefined ? [] : [rev])]);
  if (r.exitCode !== 0) return null;
  for (const hit of r.stdout.toString().split("\0").filter(Boolean)) {
    const file = rev === undefined ? hit : hit.slice(rev.length + 1); // `git grep` on a commit prints `rev:path`
    if (file === DISMISSED_FILE) continue; // a dismissal quotes the finding, and is no copy of it
    const lines = readLines(repo, file, rev);
    if (!lines) continue;
    for (const [first] of quoteSpans(lines, quote)) {
      if (file === path && first >= span[0] && first <= span[1]) continue;
      return { path: file, line: first, text: lines[first - 1]!.trim() };
    }
  }
  return null;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Whether a dismissal covers a finding: the same path and kind, and one quote holds the other's
 * words. A reader quotes one sentence on one run and two on the next. `lexical` as in `canonPath`.
 */
export function dismissalTest(repo: string, dismissed: Dismissal[], lexical: boolean) {
  const ds = dismissed.map((d) => ({ path: canonPath(repo, d.path, lexical) ?? d.path, key: matchKey(d.quote), kind: d.kind })).filter((d) => d.key.length >= 3);
  return (path: string, kind: string, quote: string) => { const k = matchKey(quote); return ds.some((d) => d.path === path && d.kind === kind && (k.includes(d.key) || d.key.includes(k))); };
}
const evidenceOf = (v: unknown): Evidence[] => (Array.isArray(v) ? v : []).map((e: any) => ({ path: str(e?.path), line: Number.isInteger(e?.line) ? e.line : 0, text: str(e?.text) }));

/**
 * Hold a reviewer's `{findings}` to what a program can check. `added` is the diff's added lines:
 * when given, a duplicate or filler finding counts only where it overlaps them, and an untrue
 * finding that does not overlap them is a warning. Findings come back
 * with `line` re-anchored to where the quote starts. With `rev`, every file is read from that commit,
 * not from the working tree.
 */
export function validate(repo: string, answer: unknown, opts: { added?: Map<string, Set<number>>; dismissed?: Dismissal[]; rev?: string } = {}): Result {
  const rev = opts.rev;
  const canon = (p: string) => canonPath(repo, p, rev !== undefined);
  const res: Result = { findings: [], warnings: [], refused: [], outsideChange: 0, dismissed: 0 };
  const findings = answer && typeof answer === "object" ? (answer as Record<string, unknown>).findings : undefined;
  if (!Array.isArray(findings)) return { ...res, refused: [{ item: answer, errors: ["answer: expected one JSON object {\"findings\": [...]}"] }] };
  const covered = dismissalTest(repo, opts.dismissed ?? [], rev !== undefined);
  const isDismissed = (f: Finding) => covered(f.path, f.kind, f.quote);
  const seen = new Set<string>();
  for (const raw of findings) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const at = canon(str(r.path));
    const f: Finding = { kind: str(r.kind) as Kind, path: at ?? str(r.path), line: Number.isInteger(r.line) ? (r.line as number) : 0, quote: str(r.quote), evidence: evidenceOf(r.evidence), why: str(r.why), rewrite: str(r.rewrite) };
    const errors: string[] = [];
    if (!(KINDS as readonly string[]).includes(f.kind)) errors.push(`kind: "${f.kind}" is not one of ${KINDS.join(", ")}`);
    const lines = at === null ? null : readLines(repo, at, rev);
    if (!lines) errors.push(`path ${f.path}: ${at === null ? "outside the repository" : "no such file in the repository"}`);
    if (!f.why.trim()) errors.push("why: empty; say what settled it");
    const hedge = HEDGES.exec(f.why);
    if (hedge) errors.push(`why: "${hedge[0]}" marks a guess; look further and state what the files show`);
    if (f.kind === "untrue" && !f.rewrite.trim()) errors.push("rewrite: empty; give the claim reworded so it is true");
    // A rewrite is a proposal: one that breaks the rules is withheld, and the defect still blocks.
    const style = rewriteErrors(f.rewrite);
    if (style.length) { f.rewriteWithheld = style; f.rewrite = ""; }
    if (f.kind !== "filler" && f.evidence.length === 0) errors.push(f.kind === "duplicate" ? "evidence: cite the other copy, with its path, line and text" : "evidence: needs at least one line you read, with its path, line and text");
    for (const e of f.evidence) {
      const p = canon(e.path);
      if (p === null) { errors.push(`evidence ${e.path}:${e.line}: outside the repository`); continue; }
      e.path = p;
      const c = checkEvidence(repo, e, rev);
      if ("error" in c) errors.push(c.error); else e.line = c.line; // the line the text is on, so the claim's own lines are judged by where the text really is
    }
    let span: [number, number] | null = null;
    if (lines) {
      span = locateQuote(lines, f.line, f.quote);
      if (span === null) errors.push(`quote: not found in ${f.path} within ${QUOTE_SLACK} lines of line ${f.line}; copy it exactly from the file`);
      else {
        f.line = span[0];
        const inSpan = (e: Evidence) => e.path === f.path && e.line >= span![0] && e.line <= span![1];
        if (f.kind === "untrue" && f.evidence.some(inSpan)) errors.push("evidence: the claim's own lines are not evidence of it; cite the code or file that shows it");
        if (f.kind === "duplicate" && f.evidence.length > 0 && f.evidence.every(inSpan)) errors.push("evidence: the other copy must stand somewhere else than the quote");
      }
    }
    if (errors.length) { res.refused.push({ item: raw, errors }); continue; }
    // A reader judges a copied sentence filler on sight, without searching. A word-for-word copy elsewhere makes it a duplicate.
    if (f.kind === "filler") {
      const copy = findCopy(repo, f.path, span!, f.quote, rev);
      if (copy) {
        f.kind = "duplicate";
        f.evidence = [copy];
        f.why = `${f.why} The same words stand at ${copy.path}:${copy.line}.`;
        f.rewrite = "";
        f.rewriteWithheld = undefined;
      }
    }
    let inChange = true;
    if (opts.added) {
      const added = opts.added.get(f.path);
      inChange = false;
      for (let l = span![0]; l <= span![1] && !inChange; l++) inChange = added?.has(l) ?? false;
      if (!inChange && f.kind !== "untrue") { res.outsideChange++; continue; }
    }
    if (isDismissed(f)) { res.dismissed++; continue; }
    const key = `${f.path}\0${matchKey(f.quote)}\0${f.line}\0${f.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    (inChange ? res.findings : res.warnings).push(f);
  }
  return res;
}

/** Dismissals from a JSONL file on disk, one `{path, quote, kind, reason}` per line. A missing file is none; a bad line throws. */
export function readDismissed(file: string): Dismissal[] {
  return existsSync(file) ? parseDismissed(readFileSync(file, "utf8").split("\n"), file) : [];
}

/**
 * The dismissals file as commit `rev` holds it. A commit without one has none. A dismissals file on
 * disk that differs from it does not count, and a hint on standard error says so.
 */
export function dismissedAt(repo: string, rev: string): Dismissal[] {
  const held = readLines(repo, DISMISSED_FILE, rev);
  const disk = readLines(repo, DISMISSED_FILE);
  if (disk !== null && disk.join("\n") !== held?.join("\n")) process.stderr.write(`docledger: ${DISMISSED_FILE} on disk differs from the one in ${rev.slice(0, 12)}. Only a committed dismissal counts. Commit it, then run again.\n`);
  return parseDismissed(held ?? [], `${rev}:${DISMISSED_FILE}`);
}

function parseDismissed(lines: string[], file: string): Dismissal[] {
  return lines.flatMap((l, i) => {
    if (!l.trim()) return [];
    let d: any;
    try { d = JSON.parse(l); } catch { throw new Error(`${file}:${i + 1}: not JSON`); }
    if (!str(d?.path) || !str(d?.quote).trim() || !(KINDS as readonly string[]).includes(d?.kind)) throw new Error(`${file}:${i + 1}: needs path, quote and kind`);
    if (!str(d?.reason).trim()) throw new Error(`${file}:${i + 1}: reason is empty; a dismissal says why the finding is not a defect`);
    return [d as Dismissal];
  });
}

/** The reviewer's answer from model output: plain JSON, a fenced block, or the outermost braces. */
export function parseAnswer(text: string): unknown {
  const tries = [text, /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text)?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const t of tries) { if (!t?.trim()) continue; try { return JSON.parse(t); } catch { /* next */ } }
  throw new Error("the answer holds no JSON object");
}

/** The findings as a person reads them, each with a dismissal line ready to fill in and paste. */
export function report(r: Result): string {
  const head = `docledger: ${r.findings.length} finding(s) block this change, ${r.warnings.length} warning(s) on text it did not touch (${r.refused.length} refused, ${r.outsideChange} outside the change, ${r.dismissed} dismissed)`;
  const show = (label: string) => (f: Finding) => [
    `${f.path}:${f.line} [${f.kind}]${label}`,
    `  quote:    "${matchKey(f.quote)}"`,
    ...f.evidence.map((e) => `  evidence: ${e.path}:${e.line}  ${norm(e.text)}`),
    `  why:      ${f.why}`,
    `  rewrite:  ${f.rewriteWithheld ? `withheld (${f.rewriteWithheld.join("; ")}); write the fix yourself` : f.rewrite.trim() ? `"${f.rewrite}"` : "delete it"}`,
    `  dismiss:  ${JSON.stringify({ path: f.path, quote: f.quote, kind: f.kind, reason: "" })}`,
  ].join("\n");
  return [head, ...r.findings.map(show("")), ...r.warnings.map(show(" warning"))].join("\n\n") + "\n";
}

/** `validate`, except that an answer that is not one `{findings}` object throws: the gate does not pass on an error. */
export function checked(repo: string, answer: unknown, opts: Parameters<typeof validate>[2]): Result {
  const r = validate(repo, answer, opts);
  if (r.findings.length === 0 && r.refused.length === 1 && r.refused[0]!.errors[0]!.startsWith("answer:")) throw new Error(r.refused[0]!.errors[0]!);
  return r;
}

/** Print a result, the refused items on standard error, and return the exit code. */
export function printResult(r: Result, json: boolean, extra: Record<string, unknown> = {}): 0 | 1 {
  for (const x of r.refused) process.stderr.write(`refused: ${JSON.stringify(x.item)}\n  ${x.errors.join("\n  ")}\n`);
  process.stdout.write(json ? JSON.stringify({ ...extra, ...r }, null, 2) + "\n" : report(r));
  return r.findings.length ? 1 : 0;
}

/**
 * Environment variables that change how git reads a pathspec or how much context a patch has. With
 * `GIT_LITERAL_PATHSPECS=1` a magic pathspec matches nothing, and `GIT_DIFF_OPTS` overrides `-U3`.
 * Every git call runs without them, so they cannot change the hash or the reader's diff.
 */
const GIT_UNSET = ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS", "GIT_DIFF_OPTS"];

/** Every git call goes through here: in `repo`, with names unquoted and the variables of `GIT_UNSET` removed. */
function spawnGit(repo: string, a: string[], env: Record<string, string> = {}) {
  const e: Record<string, string | undefined> = { ...process.env, ...env };
  for (const k of GIT_UNSET) delete e[k];
  return Bun.spawnSync(["git", "-C", repo, "-c", "core.quotePath=false", ...a], { stdout: "pipe", stderr: "pipe", env: e });
}

/** One git command in `repo`. A failure throws with git's message. */
export function git(repo: string, ...a: string[]): string {
  const r = spawnGit(repo, a);
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

/**
 * Every diff that feeds the receipt's hash, the added lines or the reader runs with these. Git
 * configuration and attributes cannot then change its shape: no color, external tool, text
 * conversion, binary verdict, rename, order file, relative path, hidden submodule or bare empty line.
 */
const DIFF = ["-c", "diff.suppressBlankEmpty=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "--no-renames", "--no-relative", "--ignore-submodules=none", "--submodule=short", "-O/dev/null"];

/** The diff from one commit to another, as the reader gets it: unified, with `a/` and `b/` prefixes. */
export const changeDiff = (repo: string, from: string, to: string) =>
  git(repo, ...DIFF, "--patch", "--full-index", "-U3", "--inter-hunk-context=0", "--diff-algorithm=myers", "--indent-heuristic", "--src-prefix=a/", "--dst-prefix=b/", from, to);

/** The paths that a change touches. */
export const changedFiles = (repo: string, s: Stamp) => git(repo, ...DIFF, "--name-only", "-z", s.mergeBase, s.head).split("\0").filter(Boolean);

export const RECEIPT_VERSION = 1;
/** The change `base...HEAD`, pinned to commit IDs, as a receipt records it. */
export type Stamp = { version: number; base: string; mergeBase: string; head: string; diffHash: string };
/** A stamp, the parsed answer of the model that reviewed that change, and the positions in `answer.findings` of the items the checker refused then. */
export type Receipt = Stamp & { answer: unknown; refused: number[] };

const itemsOf = (answer: unknown): unknown[] => { const f = (answer as { findings?: unknown } | null)?.findings; return Array.isArray(f) ? f : []; };
/** The positions in the answer's findings of the items that a result refused. */
const refusedAt = (answer: unknown, r: Result) => { const items = itemsOf(answer); return r.refused.map((x) => items.indexOf(x.item)).sort((a, b) => a - b); };

/**
 * Pin the change `base...HEAD`. Take the stamp before the review, so that a commit made during the
 * model call is not in the receipt. The hash covers the mode and content ID of each changed file,
 * from a diff with the pins of `DIFF`, so git configuration and attributes cannot change it. It
 * leaves out the dismissals file: a dismissal committed after the review does not make the receipt stale.
 *
 * The base must not move with HEAD. With `HEAD~1` or the current branch as the base, a new commit
 * would change what the receipt names, and an empty diff would pass. So the base is a ref other
 * than the current branch, such as `origin/main`, a tag or `@{u}`, or a commit ID. Expressions such
 * as `HEAD~1` or `main~1` are refused.
 */
export function stamp(repo: string, base: string): Stamp {
  const head = git(repo, "rev-parse", "--verify", "HEAD^{commit}").trim();
  git(repo, "rev-parse", "--verify", `${base}^{commit}`);
  const full = git(repo, "rev-parse", "--symbolic-full-name", base).trim();
  const current = spawnGit(repo, ["symbolic-ref", "-q", "HEAD"]).stdout.toString().trim();
  const fixed = /^refs\/\S+$/.test(full) ? full !== current : full === "" && /^[0-9a-f]{7,64}$/i.test(base);
  if (!fixed) throw new Error(`base "${base}" moves with HEAD. Name a branch other than the current one, a tag, or a commit ID`);
  const mergeBase = git(repo, "merge-base", base, head).trim();
  const raw = withoutDismissals(git(repo, ...DIFF, "--raw", "--no-abbrev", "-z", mergeBase, head));
  return { version: RECEIPT_VERSION, base, mergeBase, head, diffHash: "sha256:" + createHash("sha256").update(raw).digest("hex") };
}

/**
 * The `--raw -z` entries of a diff, less the dismissals file. Only the entry whose path is exactly
 * the dismissals file, as a regular file on both sides or absent on one, is left out. A directory,
 * a symlink or a submodule of that name stays in the hash. No pathspec does this, since an
 * environment variable can change how git reads one.
 */
export function withoutDismissals(raw: string): string {
  const parts = raw.split("\0");
  const out: string[] = [];
  // With --no-renames each entry is ":<mode> <mode> <id> <id> <status>", then one path.
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const modes = parts[i]!.slice(1).split(" ").slice(0, 2);
    if (parts[i + 1] === DISMISSED_FILE && modes.every((m) => /^(100644|100755|000000)$/.test(m))) continue;
    out.push(parts[i]!, parts[i + 1]!);
  }
  return out.join("\0");
}

/**
 * A writer reviews what HEAD holds. A tracked file that differs from HEAD, in the index or in the
 * working tree, would put other text in front of the reader than the receipt names. Untracked files
 * are not in HEAD, and the checks never read them. That holds inside a submodule too. The index can
 * hide an edit behind `assume-unchanged` or `skip-worktree`, so the working tree is also compared
 * through a fresh index of HEAD, which has neither. A sparse checkout leaves files out of the
 * working tree, so it fails here too, with its own message and the reason `hidden`.
 */
export class DirtyTreeError extends Error {
  /** `changed`: a tracked file differs from HEAD. `hidden`: a sparse checkout or `skip-worktree` leaves a file out of the working tree. */
  constructor(message: string, readonly reason: "changed" | "hidden") { super(message); }
}

/** A writer's own index file in the git directory, and git's lock on it. `pruneIndexFiles` removes only these. */
const indexFileName = () => `docledger-index-${process.pid}-${randomBytes(4).toString("hex")}`;
const INDEX_FILE_NAME = /^docledger-index-\d+-[0-9a-f]{8}(\.lock)?$/;

export function assertCommitted(repo: string): void {
  const run = (env: Record<string, string>, ...a: string[]) => {
    const r = spawnGit(repo, ["-c", "core.fsmonitor=false", ...a], env);
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString().trim()}`);
    return r.stdout.toString();
  };
  const status = (env: Record<string, string>) => run(env, "status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=untracked").split("\0").filter((e) => /^[ MADRCUT?!]{2} /.test(e)).map((e) => e.slice(3));
  // Each run has its own index file, so two gates on one repository do not lock each other out.
  const fresh = { GIT_INDEX_FILE: join(git(repo, "rev-parse", "--absolute-git-dir").trim(), indexFileName()) };
  let dirty: string[];
  try {
    run(fresh, "read-tree", "HEAD");
    dirty = [...new Set([...status({}), ...status(fresh)])];
  } finally { rmSync(fresh.GIT_INDEX_FILE, { force: true }); }
  const skipped = new Set(run({}, "ls-files", "-t", "-z").split("\0").filter((e) => e.startsWith("S ")).map((e) => e.slice(2)));
  const hidden = dirty.filter((p) => skipped.has(p));
  if (hidden.length) throw new DirtyTreeError(`${hidden.length} file(s) are outside the sparse checkout, or marked skip-worktree: ${hidden.slice(0, 5).join(", ")}. The working tree does not hold what HEAD holds. Review in a full checkout: run \`git sparse-checkout disable\`, or \`git update-index --no-skip-worktree\` on them`, "hidden");
  if (dirty.length) throw new DirtyTreeError(`${dirty.length} tracked file(s) differ from HEAD: ${dirty.slice(0, 5).join(", ")}. Commit or stash them, then review again. A receipt names what HEAD holds`, "changed");
}

/**
 * Remove the index files that a writer left in the git directory, for example when it was killed
 * during `git read-tree`. Only a regular file whose name `indexFileName` makes, or git's lock on one,
 * and older than `SNAPSHOT_MAX_AGE_MS` goes. It returns the names it removed.
 */
export function pruneIndexFiles(repo: string, now = Date.now()): string[] {
  const dir = git(repo, "rev-parse", "--absolute-git-dir").trim();
  const stale = readdirSync(dir).filter((n) => {
    if (!INDEX_FILE_NAME.test(n)) return false;
    const st = lstatSync(join(dir, n), { throwIfNoEntry: false });
    return st !== undefined && st.isFile() && now - st.mtimeMs > SNAPSHOT_MAX_AGE_MS;
  });
  for (const n of stale) rmSync(join(dir, n), { force: true });
  return stale;
}

/** The folder of the reader's snapshots, under the git directory that every worktree shares. */
export function snapshotDir(repo: string): string {
  return join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim(), "docledger-snapshots");
}

/** A snapshot's name: the time it was made, in milliseconds, then a random part. */
const SNAPSHOT_NAME = /^(\d{13})-[0-9a-f]{16}$/;
/** A snapshot older than this belongs to no running gate, and the next gate removes it. */
export const SNAPSHOT_MAX_AGE_MS = 3_600_000;

/** A new snapshot's path. The gate keeps it before `addSnapshot`, so that a checkout cut short still gets removed. */
export const newSnapshotPath = (repo: string) => join(snapshotDir(repo), `${Date.now()}-${randomBytes(8).toString("hex")}`);

/**
 * A detached worktree of commit `head` at `path`, for the reader to read. An edit to the working
 * tree during the model call then cannot reach the reader. No hook runs on its checkout.
 */
export function addSnapshot(repo: string, path: string, head: string): void {
  git(repo, "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--quiet", path, head);
}

/** The paths of the worktrees that git has a record of, as their records name them. */
function worktreePaths(repo: string): string[] {
  const r = spawnGit(repo, ["worktree", "list", "--porcelain", "-z"]);
  return r.stdout.toString().split("\0").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
}

/**
 * Remove a snapshot and its worktree record. It never throws: it runs on the way out.
 * `git worktree remove --force` removes the folder and its record, and it drops the record alone
 * when the folder is gone. It touches no other worktree, so no `git worktree prune` runs: a prune
 * would also drop the record of a user's worktree whose folder moved. A folder that git has no
 * record of is a snapshot whose checkout never finished, and it is deleted as a plain folder.
 *
 * `git worktree remove` fails on a folder with no `.git` and on a locked worktree. On a symlink it
 * follows the link and deletes what the link points to, so a symlink never goes to git. In those
 * cases a path in `snapshotDir` with a snapshot's name is removed here: the folder without following
 * a symlink, then the one record whose `gitdir` file points into it.
 */
export function removeSnapshot(repo: string, path: string): void {
  const report = (why: string): void => { process.stderr.write(`docledger: could not remove the snapshot ${path}: ${why}\n`); };
  const link = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  let why = "it is a symlink";
  if (!link) {
    if (!worktreePaths(repo).includes(path)) { rmSync(path, { recursive: true, force: true }); return; }
    const r = spawnGit(repo, ["worktree", "remove", "--force", path]);
    if (r.exitCode === 0) return;
    why = r.stderr.toString().trim();
  }
  try {
    if (dirname(path) !== snapshotDir(repo) || !SNAPSHOT_NAME.test(basename(path))) return report(why);
    // rmSync removes a symlink itself, never its target, and follows no symlink inside a folder.
    rmSync(path, { recursive: true, force: true });
    const records = join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").trim(), "worktrees");
    let ids: string[] = [];
    try { ids = readdirSync(records); } catch { /* no records */ }
    for (const id of ids) {
      let gitdir: string;
      try { gitdir = readFileSync(join(records, id, "gitdir"), "utf8").trim(); } catch { continue; }
      // Compared as written: a resolved symlink would name the record of the folder it points to.
      if (resolve(records, id, gitdir) === join(path, ".git")) rmSync(join(records, id), { recursive: true, force: true });
    }
  } catch (e) { report((e as Error).message); }
}

/**
 * Remove the snapshots that a gate left behind, for example after a crash. Only a path in
 * `snapshotDir` with a snapshot's name and older than `SNAPSHOT_MAX_AGE_MS` goes, through
 * `removeSnapshot`. A younger one can belong to a gate that still runs. A name dated in the future
 * is never old enough. It returns the names it removed.
 */
export function pruneSnapshots(repo: string, now = Date.now()): string[] {
  const dir = snapshotDir(repo);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { /* no folder yet */ }
  // A record whose folder is gone still counts, so that it does not stay behind.
  for (const p of worktreePaths(repo)) if (dirname(p) === dir) names.push(p.slice(dir.length + 1));
  const stale = [...new Set(names)].filter((n) => { const m = SNAPSHOT_NAME.exec(n); return m !== null && now - Number(m[1]) > SNAPSHOT_MAX_AGE_MS; });
  for (const n of stale) removeSnapshot(repo, join(dir, n));
  return stale;
}

/** `p` with symlinks resolved in the part of it that exists. The rest is kept as it is. */
function realish(p: string): string {
  const rest: string[] = [];
  for (let at = resolve(p); ; at = dirname(at)) {
    try { return join(realpathSync(at), ...[...rest].reverse()); } catch { /* go up */ }
    if (dirname(at) === at) return resolve(p);
    rest.push(at.slice(dirname(at).length).replace(/^\//, ""));
  }
}

/** The forms of a folder to compare a path with: as given, and with its symlinks resolved. */
export const rootForms = (root: string) => [...new Set([resolve(root), realish(root)])];

/**
 * A reader's path, made relative to the repository. A reader of a snapshot can name a file by its
 * absolute path under the snapshot, or under the repository. `roots` lists the forms of those two
 * folders, the snapshot's first, from `rootForms`. A path is compared as written and with its
 * symlinks resolved, since /var is /private/var on macOS. Its `..` parts are resolved first, so a
 * path that leaves one root is compared with the others: `<snapshot>/../../../README.md` names the
 * repository's README.md when the snapshots are in the repository's `.git`, and it maps to
 * `README.md`. A path under no root stays as it is, and the checks refuse it. The checks also refuse
 * a path that maps to a file HEAD does not hold, such as `.git/docledger-snapshots/x` from `<snapshot>/../x`.
 */
export function relativePath(roots: string[], p: string): string {
  if (!isAbsolute(p)) return p;
  for (const root of roots) {
    for (const form of [resolve(p), realish(p)]) {
      const rel = relative(root, form);
      if (rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) return rel;
    }
  }
  return p;
}

/** The answer with every finding path and evidence path made relative by `relativePath`. */
export function relativePaths(answer: unknown, roots: string[]): unknown {
  const findings = answer && typeof answer === "object" ? (answer as Record<string, unknown>).findings : undefined;
  if (!Array.isArray(findings)) return answer;
  const fix = (x: unknown) => (x && typeof x === "object" && typeof (x as Record<string, unknown>).path === "string" ? { ...(x as Record<string, unknown>), path: relativePath(roots, (x as Record<string, string>).path) } : x);
  return { ...(answer as Record<string, unknown>), findings: findings.map((f) => {
    const g = fix(f) as Record<string, unknown>;
    return g && typeof g === "object" && Array.isArray(g.evidence) ? { ...g, evidence: g.evidence.map(fix) } : g;
  }) };
}

/**
 * The gate, `--receipt` and `--verify-receipt` read the dismissals as HEAD holds them. A file on disk
 * would let uncommitted work change a verdict, so these modes refuse `--dismissed`.
 */
export const NO_DISMISSED_FILE = "--dismissed FILE is for a check of the working tree. The gate, --receipt, --verify-receipt and --print-diff read .docledger-dismissed.jsonl as HEAD holds it, or need none. Commit the dismissal, then run again";

/**
 * Check an answer against the stamped change, with every file read as the stamp's HEAD holds it.
 * The gate, the checker with `--receipt` and the verifier all check through this one path, so the
 * writer and the verifier read the same text.
 */
export function checkAt(repo: string, s: Stamp, answer: unknown, dismissed: Dismissal[]): Result {
  return checked(repo, answer, { added: addedLines(changeDiff(repo, s.mergeBase, s.head)), dismissed, rev: s.head });
}

/** The receipt sits in the git directory of the worktree: local, and never tracked. */
export const receiptPath = (repo: string) => join(git(repo, "rev-parse", "--absolute-git-dir").trim(), "docledger-receipt.json");

/** Record that a model reviewed the stamped change, with its parsed answer and what the checker made of it. The gate and the skill both write through this, and a new review replaces the receipt. */
export function writeReceipt(repo: string, s: Stamp, answer: unknown, r: Result): string {
  const file = receiptPath(repo);
  const receipt: Receipt = { ...s, answer, refused: refusedAt(answer, r) };
  writeFileSync(file, JSON.stringify(receipt, null, 2) + "\n");
  return file;
}

/** The receipt, or null when there is none. An unreadable receipt or an unknown format version throws. */
export function readReceipt(repo: string): Receipt | null {
  const file = receiptPath(repo);
  if (!existsSync(file)) return null;
  let r: any;
  try { r = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`${file}: not JSON`); }
  if (r?.version !== RECEIPT_VERSION) throw new Error(`${file}: format version ${JSON.stringify(r?.version)} is unknown. This docledger reads version ${RECEIPT_VERSION}`);
  if (!str(r.base) || !str(r.head) || !str(r.diffHash) || !("answer" in r) || !Array.isArray(r.refused) || !r.refused.every(Number.isInteger)) throw new Error(`${file}: needs base, head, diffHash, answer and refused`);
  return r as Receipt;
}

export type Verdict = { status: "no change" | "missing" | "stale"; message: string } | { status: "checked"; message: string; result: Result };

/**
 * Check a change against its receipt, with no model call. If the change is the one the receipt
 * records, check the stored answer again through `checkAt`. `base` defaults to the base the receipt
 * records, but a gate must pass its own. A failure to run throws.
 */
export function verifyReceipt(repo: string, base: string | undefined): Verdict {
  let receipt = base === undefined ? readReceipt(repo) : undefined;
  const ref = base ?? receipt?.base;
  const again = `Review the change, then verify again. Run \`docledger-gate --base ${ref ?? "BASE"}\`, or the docledger skill in an agent session.`;
  if (ref === undefined) return { status: "missing", message: `docledger: no receipt at ${receiptPath(repo)}. ${again}` };
  const s = stamp(repo, ref);
  if (!changeDiff(repo, s.mergeBase, s.head).trim()) return { status: "no change", message: "docledger: no change" };
  if (receipt === undefined) receipt = readReceipt(repo);
  if (receipt === null) return { status: "missing", message: `docledger: no receipt at ${receiptPath(repo)}. ${again}` };
  if (receipt.diffHash !== s.diffHash) return { status: "stale", message: `docledger: the receipt is stale. The diff ${ref}...HEAD changed after the review of ${receipt.head.slice(0, 12)}. ${again}` };
  const dismissed = dismissedAt(repo, s.head);
  let result: Result;
  try { result = checkAt(repo, s, receipt.answer, dismissed); } catch (e) { throw new Error(`${receiptPath(repo)}: ${(e as Error).message}`); }
  // The diff is the same, but a file outside it can differ, for example after a rebase. An item that
  // the review accepted, that HEAD now refuses and that no dismissal covers could still block.
  const before = new Set(receipt.refused);
  const items = itemsOf(receipt.answer);
  const covered = dismissalTest(repo, dismissed, true);
  const isCovered = (i: number) => { const x = (items[i] ?? {}) as Record<string, unknown>; return covered(canonPath(repo, str(x.path), true) ?? str(x.path), str(x.kind), str(x.quote)); };
  // Only an item on a file that the diff touches can block. Elsewhere it is a warning or dropped.
  const touched = new Set(changedFiles(repo, s));
  const inDiff = (i: number) => touched.has(canonPath(repo, str(((items[i] ?? {}) as Record<string, unknown>).path), true) ?? "");
  const lost = refusedAt(receipt.answer, result).filter((i) => !before.has(i) && !isCovered(i) && inDiff(i));
  if (lost.length) return { status: "stale", message: `docledger: the receipt is stale. Item(s) ${lost.join(", ")} of the review no longer check against HEAD, though the diff ${ref}...HEAD is the same. ${again}` };
  return { status: "checked", message: `docledger: the receipt matches ${ref}...HEAD. The stored answer is checked again against HEAD.`, result };
}

/** The command line. It returns the exit code, so that a large output drains before the process ends. */
async function main(): Promise<number> {
  const json = process.argv.includes("--json");
  try {
    const { values: o } = parseArgs({
      args: process.argv.slice(2), strict: true, allowPositionals: false,
      options: { repo: { type: "string" }, diff: { type: "string" }, dismissed: { type: "string" }, base: { type: "string" }, json: { type: "boolean" }, receipt: { type: "boolean" }, "verify-receipt": { type: "boolean" }, "print-diff": { type: "boolean" } },
    });
    const top = () => git(resolve(o.repo ?? "."), "rev-parse", "--show-toplevel").trim();
    if (o.dismissed !== undefined && (o["verify-receipt"] || o.receipt || o["print-diff"])) throw new Error(NO_DISMISSED_FILE);
    if (o["verify-receipt"]) {
      const v = verifyReceipt(top(), o.base);
      if (v.status === "checked") {
        if (!json) console.log(v.message);
        return printResult(v.result, json, { status: v.status });
      }
      process.stdout.write(json ? JSON.stringify({ status: v.status, message: v.message }, null, 2) + "\n" : v.message + "\n");
      return v.status === "no change" ? 0 : 1;
    }
    if (o["print-diff"] || o.receipt) {
      if (o.base === undefined) throw new Error("--receipt and --print-diff need --base REF");
      const repo = top();
      if (o["print-diff"]) { const s = stamp(repo, o.base); process.stdout.write(changeDiff(repo, s.mergeBase, s.head)); return 0; }
      assertCommitted(repo);
      const s = stamp(repo, o.base);
      const d = changeDiff(repo, s.mergeBase, s.head);
      // A receipt records a review of base...HEAD only. A diff file that is not that diff gets no receipt.
      if (o.diff !== undefined && readFileSync(o.diff, "utf8") !== d) throw new Error(`${o.diff} is not the diff ${o.base}...HEAD. Write it with \`--print-diff --base ${o.base}\` and review it`);
      // An empty change gets no receipt, as in the gate: there is nothing for a reader to review.
      if (!d.trim()) { console.log("docledger: no change"); return 0; }
      const dismissed = dismissedAt(repo, s.head);
      const answer = parseAnswer(await Bun.stdin.text());
      const r = checkAt(repo, s, answer, dismissed);
      writeReceipt(repo, s, answer, r);
      return printResult(r, json);
    }
    const repo = resolve(o.repo ?? ".");
    const dismissed = readDismissed(o.dismissed ?? join(repo, DISMISSED_FILE));
    const answer = parseAnswer(await Bun.stdin.text());
    const diff = o.diff === undefined ? undefined : readFileSync(o.diff, "utf8");
    return printResult(checked(repo, answer, { added: diff ? addedLines(diff) : undefined, dismissed }), json);
  } catch (e) {
    process.stderr.write(`docledger: ${(e as Error).message}\n`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = await main();
