// The public repository names no tracker id, no local path, no e-mail address and no private name.
//
// It scans the text and the path of every tracked file. No path is exempt. A tracker id is a token shaped like an id: `rg-`,
// `ph-` or `bd-`, then three or more lower-case letters or digits, not followed by `-` or a letter. A local path is a macOS or
// Linux home, a path under the home folder written as `~/` and a letter or digit, or a macOS temp folder. Any e-mail address is a hit, because no tracked file
// needs one.
//
// Private names are never written in the repository, so no list of them lives here. When a terms file is present, a second
// test guards them: the file `DOCLEDGER_STRIP_TERMS` names, or else `.strip-terms` at the repository root. It holds one term per
// line, and blank lines and lines that start with `#` are ignored. Git ignores the file, and it must never be committed. A term
// is a case-insensitive substring of a tracked file's text or path. The report names the file, the line and the position of the
// term in the list, never the term. With no terms file, that test is skipped. A terms file with no term fails, because it
// guards nothing. A tracker whose prefix is itself a private name is guarded by the terms test, not by the id shape.
//
// What it does not catch: an id in upper case or followed by `-`, a name split across lines or in another spelling, the text of
// a file that holds a NUL byte (only its path is checked), git history, commit messages and untracked files.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

const ID_SHAPE = /(?<![\w-])(?:rg|ph|bd)-[a-z0-9]{3,}(?:\.\d+)?(?![\w-])/g;
const LOCAL_PATH = [/\/Users\//, /\/home\/[a-z]/, /~\/[A-Za-z0-9]/, /\/private\/tmp/, /\/var\/folders/];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

/** What one text names that the public repository must not: an id, a local path, an e-mail address. One entry per line. */
function problems(text: string): string[] {
  const found: string[] = [];
  text.split("\n").forEach((line, i) => {
    const hit = [...line.matchAll(ID_SHAPE)].map((m) => `a tracker id (${m[0].split("-")[0]}-)`);
    LOCAL_PATH.forEach((re, n) => {
      if (re.test(line)) hit.push(`a local path (pattern ${n + 1})`);
    });
    if (EMAIL.test(line)) hit.push("an e-mail address");
    if (hit.length) found.push(`${i + 1}: ${[...new Set(hit)].join(", ")}`);
  });
  return found;
}

/** The terms in a terms file's text: one per line, blank lines and `#` lines ignored. */
function parseTerms(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

/** The terms file to read: the one DOCLEDGER_STRIP_TERMS names, else `.strip-terms` at the root when it exists, else null. */
function termsFile(root = ROOT, env = process.env): string | null {
  if (env.DOCLEDGER_STRIP_TERMS) return env.DOCLEDGER_STRIP_TERMS;
  const local = join(root, ".strip-terms");
  return existsSync(local) ? local : null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One case-insensitive pattern per term. Matching and masking both use it, so they fold case the same way. */
const termRe = (term: string, flags = "iu") => new RegExp(escapeRe(term), flags);

/** The text with each term replaced by `[term N]`, the longest term first in one pass, so that no part of a longer term stays. */
function maskTerms(s: string, terms: string[]): string {
  const order = terms.map((term, i) => [term, i] as const).sort((a, b) => b[0].length - a[0].length);
  const all = new RegExp(order.map(([term]) => `(${escapeRe(term)})`).join("|"), "giu");
  return s.replace(all, (...groups: unknown[]) => {
    const at = groups.slice(1, order.length + 1).findIndex((g) => g !== undefined);
    return `[term ${order[at]![1] + 1}]`;
  });
}

/** Where a file's path or text names a term, as `path: path names term N` and `path:line: term N`. Never the term itself. */
function termProblems(file: string, text: string, terms: string[]): string[] {
  const res = terms.map((term) => termRe(term));
  const at = (s: string) => res.flatMap((re, i) => (re.test(s) ? [`term ${i + 1}`] : []));
  const found: string[] = [];
  const inPath = at(file);
  if (inPath.length) found.push(`${maskTerms(file, terms)}: path names ${inPath.join(", ")}`);
  text.split("\n").forEach((line, i) => {
    const hit = at(line);
    if (hit.length) found.push(`${maskTerms(file, terms)}:${i + 1}: ${hit.join(", ")}`);
  });
  return found;
}

type Tracked = { names: string[]; text: Map<string, string> };

/** Every tracked path, and the text of each tracked file that reads as text. Null when `root` is not a git checkout. */
function tracked(root = ROOT): Tracked | null {
  const ls = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root, stdout: "pipe", stderr: "ignore" });
  if (ls.exitCode !== 0) return null;
  const names = ls.stdout.toString().split("\0").filter(Boolean);
  const text = new Map<string, string>();
  for (const f of names) {
    let t: string;
    try {
      t = readFileSync(join(root, f), "utf8");
    } catch {
      continue;
    }
    if (!t.includes("\0")) text.set(f, t);
  }
  return { names, text };
}

/** Every id, local path and address in the tracked paths and texts of `root`. */
function shapeHits(files: Tracked): string[] {
  return files.names.flatMap((f) => [
    ...problems(f).map((p) => `${f}: path names ${p.replace(/^1: /, "")}`),
    ...problems(files.text.get(f) ?? "").map((p) => `${f}:${p}`),
  ]);
}

/** Every hit of a term in the tracked paths and texts. */
function termHits(files: Tracked, terms: string[]): string[] {
  return files.names.flatMap((f) => termProblems(f, files.text.get(f) ?? "", terms));
}

const files = tracked();

describe("strip", () => {
  test.skipIf(!files)("no tracked file or path names a tracker id, a local path or an e-mail address", () => {
    const hits = shapeHits(files!);
    console.log(`strip: ${files!.names.length} tracked paths and ${files!.text.size} text files scanned for ids, paths and addresses`);
    expect(hits).toEqual([]);
  });

  test("the check can go red: an id, each local path, an address and a path name are found", () => {
    const shaped = (prefix: string) => [prefix, "a1b"].join("-");
    for (const prefix of ["rg", "ph", "bd"]) expect(problems(`see ${shaped(prefix)} for why\n`)).toHaveLength(1);
    expect(problems(`see ${shaped("rg")}.2 for why\n`)).toHaveLength(1);
    const paths = [
      ["", "Users", "someone", "repo"].join("/"),
      ["", "home", "someone", "repo"].join("/"),
      ["~", "code", "repo"].join("/"),
      ["", "private", "tmp", "x"].join("/"),
      ["", "var", "folders", "x"].join("/"),
    ];
    for (const p of paths) expect(problems(`at ${p}\n`)).toHaveLength(1);
    expect(problems("mail someone" + "@" + "example.com\n")).toHaveLength(1);
    const planted: Tracked = { names: [`notes/${shaped("bd")}.md`], text: new Map([[`notes/${shaped("bd")}.md`, "clean\n"]]) };
    expect(shapeHits(planted)).toHaveLength(1);
  });

  test("the check stays quiet on what is not an id or a path", () => {
    for (const ok of [
      "mkdtempSync(join(tmpdir(), 'rg-test-'))",
      "a graph-node and an epoch-time",
      "bun@1.4.5",
      "a word that ends in home",
      "the bin folder ~/.bun/bin",
      "symlinks resolved, since /var is /private/var on macOS",
    ]) {
      expect(problems(`${ok}\n`)).toEqual([]);
    }
  });

  const termsPath = termsFile();
  test.skipIf(!termsPath || !files)("no tracked file or path names a private term from the terms file", () => {
    const terms = parseTerms(readFileSync(termsPath!, "utf8"));
    expect(terms.length).toBeGreaterThan(0);
    const hits = termHits(files!, terms);
    console.log(`strip: ${files!.names.length} tracked paths and ${files!.text.size} text files checked against ${terms.length} terms`);
    expect(hits).toEqual([]);
  });

  test.skipIf(!files)("no terms file is tracked: a committed terms file is itself the leak", () => {
    expect(files!.names).not.toContain(".strip-terms");
  });

  test("the terms check reads every tracked file and path: a planted term is found", () => {
    const dir = mkdtempSync(join(tmpdir(), "docledger-strip-"));
    try {
      const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "ignore", stderr: "ignore" });
      git("init", "-q");
      mkdirSync(join(dir, "docs"));
      writeFileSync(join(dir, "docs", "n.md"), "a zorblax here\n");
      writeFileSync(join(dir, "zorblax.md"), "nothing\n");
      writeFileSync(join(dir, "clean.md"), "nothing\n");
      git("add", ".");
      const hits = termHits(tracked(dir)!, ["zorblax"]).sort();
      expect(hits).toEqual(["[term 1].md: path names term 1", "docs/n.md:1: term 1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the terms matcher: text, path, case, comments, and a report that never prints the term", () => {
    const terms = parseTerms("# private names\n\nzorblax\n  \n# another\nQuuxel\n");
    expect(terms).toEqual(["zorblax", "Quuxel"]);
    expect(termProblems("src/a.ts", "one\nuse zorblax here\n", terms)).toEqual(["src/a.ts:2: term 1"]);
    expect(termProblems("src/quuxel-helper.ts", "clean\n", terms)).toEqual(["src/[term 2]-helper.ts: path names term 2"]);
    expect(termProblems("src/a.ts", "ZORBLAX and quUXEL\n", terms)).toEqual(["src/a.ts:1: term 1, term 2"]);
    expect(maskTerms("src/abcd.md", ["ab", "abc"])).toBe("src/[term 2]d.md");
    expect(termProblems("Kilo.md", "", ["kilo"])).toEqual(["[term 1].md: path names term 1"]);
    const report = termProblems("docs/ZORBLAX/zorblax.md", "zorblax\n", terms).join("\n");
    expect(report).toMatch(/term 1/);
    expect(report).not.toMatch(/zorblax/i);
  });

  test("the terms file comes from the variable or the root, and a file of comments lists no term", () => {
    expect(parseTerms("# only a comment\n\n   \n")).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "docledger-strip-"));
    try {
      writeFileSync(join(dir, ".strip-terms"), "# only a comment\n");
      expect(termsFile(dir, {})).toBe(join(dir, ".strip-terms"));
      expect(termsFile(dir, { DOCLEDGER_STRIP_TERMS: "/elsewhere" })).toBe("/elsewhere");
      expect(termsFile(join(dir, "none"), {})).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
