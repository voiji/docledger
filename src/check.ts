#!/usr/bin/env bun
/**
 * docledger's checker. It holds a reviewer's findings to what a program can check, drops the ones
 * the repository dismissed, and exits 1 when any blocking finding is left. An untrue claim in text
 * that the change did not touch is a warning: it is shown and does not block. It never calls a model. GOAL.md says what each check promises. README.md says how to run it.
 */
import { parseArgs } from "node:util";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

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

/** The repo-relative path `p` names, or null when it leaves the repository (`..`, an absolute path elsewhere, a symlink out). */
export function canonPath(repo: string, p: string): string | null {
  let root: string;
  try { root = realpathSync(repo); } catch { return null; }
  let full = resolve(root, p);
  try { full = realpathSync(full); } catch { /* not there: the caller says so */ }
  return full === root || full.startsWith(root + sep) ? relative(root, full) : null;
}

/** The lines of a file in the working tree. Null when there is no such file. */
function readLines(repo: string, rel: string): string[] | null {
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
function checkEvidence(repo: string, e: Evidence): { line: number } | { error: string } {
  const lines = readLines(repo, e.path);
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
 * files that hold the quote's longest run of letters, digits, `_` and `-`; each candidate is then
 * matched in full, line wraps and emphasis marks aside. The run is cut at any other character, so
 * that the copy holds the run as it is. A quote under five words is too short to call a copy. No
 * git: no copy found.
 */
export function findCopy(repo: string, path: string, span: [number, number], quote: string): Evidence | null {
  const words = matchKey(quote).split(" ");
  if (words.length < 5) return null;
  const longest = words.flatMap((w) => w.split(/[^\p{L}\p{N}_-]+/u)).sort((a, b) => b.length - a.length)[0]!;
  if (!longest) return null;
  const r = spawnGit(repo, ["grep", "--no-color", "-z", "-F", "-l", "-e", longest]);
  if (r.exitCode !== 0) return null;
  for (const file of r.stdout.toString().split("\0").filter(Boolean)) {
    if (file === DISMISSED_FILE) continue; // a dismissal quotes the finding, and is no copy of it
    const lines = readLines(repo, file);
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
 * words. A reader quotes one sentence on one run and two on the next.
 */
function dismissalTest(repo: string, dismissed: Dismissal[]) {
  const ds = dismissed.map((d) => ({ path: canonPath(repo, d.path) ?? d.path, key: matchKey(d.quote), kind: d.kind })).filter((d) => d.key.length >= 3);
  return (path: string, kind: string, quote: string) => { const k = matchKey(quote); return ds.some((d) => d.path === path && d.kind === kind && (k.includes(d.key) || d.key.includes(k))); };
}
const evidenceOf = (v: unknown): Evidence[] => (Array.isArray(v) ? v : []).map((e: any) => ({ path: str(e?.path), line: Number.isInteger(e?.line) ? e.line : 0, text: str(e?.text) }));

/**
 * Hold a reviewer's `{findings}` to what a program can check. `added` is the diff's added lines:
 * when given, a duplicate or filler finding counts only where it overlaps them, and an untrue
 * finding that does not overlap them is a warning. Findings come back
 * with `line` re-anchored to where the quote starts.
 */
export function validate(repo: string, answer: unknown, opts: { added?: Map<string, Set<number>>; dismissed?: Dismissal[] } = {}): Result {
  const canon = (p: string) => canonPath(repo, p);
  const res: Result = { findings: [], warnings: [], refused: [], outsideChange: 0, dismissed: 0 };
  const findings = answer && typeof answer === "object" ? (answer as Record<string, unknown>).findings : undefined;
  if (!Array.isArray(findings)) return { ...res, refused: [{ item: answer, errors: ["answer: expected one JSON object {\"findings\": [...]}"] }] };
  const covered = dismissalTest(repo, opts.dismissed ?? []);
  const isDismissed = (f: Finding) => covered(f.path, f.kind, f.quote);
  const seen = new Set<string>();
  for (const raw of findings) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const at = canon(str(r.path));
    const f: Finding = { kind: str(r.kind) as Kind, path: at ?? str(r.path), line: Number.isInteger(r.line) ? (r.line as number) : 0, quote: str(r.quote), evidence: evidenceOf(r.evidence), why: str(r.why), rewrite: str(r.rewrite) };
    const errors: string[] = [];
    if (!(KINDS as readonly string[]).includes(f.kind)) errors.push(`kind: "${f.kind}" is not one of ${KINDS.join(", ")}`);
    const lines = at === null ? null : readLines(repo, at);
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
      const c = checkEvidence(repo, e);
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
      const copy = findCopy(repo, f.path, span!, f.quote);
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
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((l, i) => {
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
 * Every git call runs without them, so they cannot change the reader's diff or its added lines.
 */
const GIT_UNSET = ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS", "GIT_DIFF_OPTS"];

/** Every git call goes through here: in `repo`, with names unquoted and the variables of `GIT_UNSET` removed. */
function spawnGit(repo: string, a: string[]) {
  const e: Record<string, string | undefined> = { ...process.env };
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
 * `changeDiff` and `changedFiles` run `git diff` with these. Git configuration and attributes
 * cannot then change its shape: no color, external tool, text conversion, binary verdict, rename, order file, relative path, hidden submodule or bare empty line.
 */
const DIFF = ["-c", "diff.suppressBlankEmpty=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "--no-renames", "--no-relative", "--ignore-submodules=none", "--submodule=short", "-O/dev/null"];

/** The change `base...HEAD`: the merge base of the two, and HEAD, as commit IDs. */
export function changeRange(repo: string, base: string): { mergeBase: string; head: string } {
  const head = git(repo, "rev-parse", "--verify", "HEAD^{commit}").trim();
  return { mergeBase: git(repo, "merge-base", base, head).trim(), head };
}

/** The diff from one commit to another, as the reader gets it: unified, with `a/` and `b/` prefixes. */
export const changeDiff = (repo: string, from: string, to: string) =>
  git(repo, ...DIFF, "--patch", "--full-index", "-U3", "--inter-hunk-context=0", "--diff-algorithm=myers", "--indent-heuristic", "--src-prefix=a/", "--dst-prefix=b/", from, to);

/** The paths that the diff from one commit to another touches. */
export const changedFiles = (repo: string, from: string, to: string) => git(repo, ...DIFF, "--name-only", "-z", from, to).split("\0").filter(Boolean);

/** The command line. It returns the exit code, so that a large output drains before the process ends. */
async function main(): Promise<number> {
  const json = process.argv.includes("--json");
  try {
    const { values: o } = parseArgs({
      args: process.argv.slice(2), strict: true, allowPositionals: false,
      options: { repo: { type: "string" }, diff: { type: "string" }, dismissed: { type: "string" }, base: { type: "string" }, json: { type: "boolean" }, "print-diff": { type: "boolean" } },
    });
    const repo = resolve(o.repo ?? ".");
    if (o["print-diff"]) {
      if (o.base === undefined) throw new Error("--print-diff needs --base REF");
      const top = git(repo, "rev-parse", "--show-toplevel").trim();
      const c = changeRange(top, o.base);
      process.stdout.write(changeDiff(top, c.mergeBase, c.head));
      return 0;
    }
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
