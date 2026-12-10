import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addedLines, canonPath, locateQuote, matchKey, parseAnswer, readDismissed, rewriteErrors, validate } from "./check";

describe("a filler finding on a word-for-word copy becomes a duplicate", () => {
  const g = mkdtempSync(join(tmpdir(), "docledger-copy-"));
  afterAll(() => rmSync(g, { recursive: true, force: true }));
  const put = (p: string, s: string) => { mkdirSync(join(g, p, ".."), { recursive: true }); writeFileSync(join(g, p), s); };
  put("docs/why.md", "# Why\n\nThe dedupe gate asserts the general case\nacross every package in the `lockfile`.\n");
  put("README.md", "# Tool\n\nThe dedupe gate asserts the general case across every package in the lockfile.\n\nThis robust tool simply works for everyone, always.\n\nRun it from src/check.ts on any repo.\n\nIt is in the box.\n");
  put("docs/run.md", "Run it from src/check.ts on any repo.\n\nIt is in the box.\n");
  Bun.spawnSync(["git", "init", "-q"], { cwd: g });
  Bun.spawnSync(["git", "add", "-A"], { cwd: g });
  const filler = (line: number, quote: string) => ({ kind: "filler", path: "README.md", line, quote, evidence: [], why: "It names no check of this tool.", rewrite: "" });

  test("a copy wrapped over lines with code marks is found, cited and relabelled", () => {
    const v = validate(g, { findings: [filler(3, "The dedupe gate asserts the general case across every package in the lockfile.")] });
    expect(v.findings[0]!.kind).toBe("duplicate");
    expect(v.findings[0]!.evidence).toEqual([{ path: "docs/why.md", line: 3, text: "The dedupe gate asserts the general case" }]);
    expect(v.findings[0]!.why).toContain("docs/why.md:3");
  });
  test("a copy is found when the longest word holds punctuation", () => {
    const v = validate(g, { findings: [filler(7, "Run it from src/check.ts on any repo.")] });
    expect(v.findings[0]!.kind).toBe("duplicate");
    expect(v.findings[0]!.evidence[0]!.path).toBe("docs/run.md");
  });
  test("a copy is found when every word is short", () => {
    const v = validate(g, { findings: [filler(9, "It is in the box.")] });
    expect(v.findings[0]!.kind).toBe("duplicate");
    expect(v.findings[0]!.evidence[0]!.path).toBe("docs/run.md");
  });
  test("filler with no copy elsewhere stays filler", () => {
    expect(validate(g, { findings: [filler(5, "This robust tool simply works for everyone, always.")] }).findings[0]!.kind).toBe("filler");
  });
  test("the dismissals file is no copy, so a dismissed filler finding stays dismissed", () => {
    const d = { path: "README.md", quote: "This robust tool simply works for everyone, always.", kind: "filler" as const, reason: "the owner keeps it" };
    put(".docledger-dismissed.jsonl", JSON.stringify(d) + "\n");
    Bun.spawnSync(["git", "add", "-A"], { cwd: g });
    expect(validate(g, { findings: [filler(5, d.quote)] }, { dismissed: [d] }).dismissed).toBe(1);
  });
});

describe("a rewrite follows the simple-english rules a program can apply", () => {
  test("a semicolon, a dash, a banned modal or a contraction is refused", () => {
    expect(rewriteErrors("It reads two files; then it stops.").join()).toContain("semicolon");
    expect(rewriteErrors("It reads two files — then it stops.").join()).toContain("dash");
    expect(rewriteErrors("It may return null.").join()).toContain("modal");
    expect(rewriteErrors("It should retry.").join()).toContain("modal");
    expect(rewriteErrors("It doesn't retry.").join()).toContain("contraction");
    expect(rewriteErrors("It's the default.").join()).toContain("contraction");
  });
  test("plain text, a possessive and code in backticks pass", () => {
    expect(rewriteErrors("It can return null. The file's first line names the tool.")).toEqual([]);
    expect(rewriteErrors("Set `const x = 1;` and `a -- b` in `may.ts`.")).toEqual([]);
    expect(rewriteErrors("")).toEqual([]);
  });
});

test("a rewrite that breaks the rules is withheld, and the finding still blocks", () => {
  const v = validate(dir, answer({ ...untrue, rewrite: "The tool reads two files; it stops after them." }));
  expect(v.findings).toHaveLength(1);
  expect(v.findings[0]!.rewrite).toBe("");
  expect(v.findings[0]!.rewriteWithheld!.join()).toContain("semicolon");
  expect(v.refused).toHaveLength(0);
});

const dir = mkdtempSync(join(tmpdir(), "docledger-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const w = (p: string, s: string) => { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), s); };

w("README.md", "# Tool\n\nIntro line.\n\nThe tool\nreads *three* files at once.\n\nThis powerful tool seamlessly handles everything.\n");
w("src/a.ts", "export const FILES = 2;\n");
w("src/u.ts", "// uses foo_bar here\n");
w("src/c.ts", "// The loader reads\n// every file twice.\n/**\n * The cache holds\n * one entry per path. */\n");
w("docs/setup.md", "# Setup\n\nRun bun install before the first build.\n");
w("CONTRIBUTING.md", "# Contributing\n\nRun bun install before the first build.\n");

const untrue = { kind: "untrue", path: "README.md", line: 5, quote: "The tool reads three files at once.", evidence: [{ path: "src/a.ts", line: 1, text: "export const FILES = 2;" }], why: "FILES is 2.", rewrite: "The tool reads two files at once." };
const duplicate = { kind: "duplicate", path: "CONTRIBUTING.md", line: 3, quote: "Run bun install before the first build.", evidence: [{ path: "docs/setup.md", line: 3, text: "Run bun install before the first build." }], why: "docs/setup.md states the same step.", rewrite: "See docs/setup.md." };
const filler = { kind: "filler", path: "README.md", line: 8, quote: "This powerful tool seamlessly handles everything.", evidence: [], why: "It states no fact about the tool.", rewrite: "" };
const answer = (...findings: object[]) => ({ findings });
const errorsOf = (v: ReturnType<typeof validate>) => v.refused.flatMap((r) => r.errors).join("\n");

describe("locating a quote", () => {
  test("one line off, wrapped and with emphasis, it is re-anchored to the real line", () => {
    const v = validate(dir, answer({ ...untrue, line: 7 }));
    expect(v.findings.map((f) => f.line)).toEqual([5]);
    expect(errorsOf(validate(dir, answer({ ...untrue, line: 20 })))).toContain("quote: not found");
  });
  test("a claim wrapped over comment lines is found when quoted as one sentence", () => {
    const lines = "// The loader reads\n// every file twice.\n/**\n * The cache holds\n * one entry per path. */\n".split("\n");
    expect(locateQuote(lines, 1, "The loader reads every file twice.")?.[0]).toBe(1);
    expect(locateQuote(lines, 5, "The cache holds one entry per path.")?.[0]).toBe(4);
  });
  test("a wrapped quote keeps one key, and an underscore inside a word stays", () => {
    expect(matchKey("The loader reads\n// every file twice.")).toBe(matchKey("The loader reads every file twice."));
    expect(locateQuote(["// uses foo_bar here"], 1, "uses foobar here")).toBeNull();
    expect(locateQuote(["// uses foo_bar here"], 1, "uses foo_bar here")?.[0]).toBe(1);
  });
});

describe("evidence", () => {
  test("a wrong evidence line is refused", () => {
    const v = validate(dir, answer({ ...untrue, evidence: [{ path: "src/a.ts", line: 1, text: "export const FILES = 3;" }] }));
    expect(v.findings).toHaveLength(0);
    expect(errorsOf(v)).toContain("not on that line");
  });
  test("a hedge in why is refused", () => {
    expect(errorsOf(validate(dir, answer({ ...untrue, why: "FILES is probably 2." })))).toContain("probably");
  });
  test("paths canonicalise, and one outside the repository is refused", () => {
    expect(canonPath(dir, "./README.md")).toBe("README.md");
    expect(canonPath(dir, "docs/../README.md")).toBe("README.md");
    expect(canonPath(dir, "../elsewhere.md")).toBeNull();
    expect(canonPath(dir, dir + "-evil/x.md")).toBeNull();
    const v = validate(dir, answer({ ...untrue, path: "./README.md" }, { ...untrue, path: "../x.md" }, { ...untrue, evidence: [{ path: "../x.md", line: 1, text: "abc" }] }));
    expect(v.findings.map((f) => f.path)).toEqual(["README.md"]);
    expect(v.refused).toHaveLength(2);
  });
  test("an untrue claim is not its own evidence, even when the cited line is a few lines off", () => {
    expect(errorsOf(validate(dir, answer({ ...untrue, evidence: [{ path: "README.md", line: 6, text: "reads three files at once." }] })))).toContain("own lines");
    expect(errorsOf(validate(dir, answer({ ...untrue, evidence: [{ path: "README.md", line: 9, text: "reads *three* files at once." }] })))).toContain("own lines");
  });
});

describe("each kind has its own rule", () => {
  test("untrue needs evidence and a rewrite", () => {
    const e = errorsOf(validate(dir, answer({ ...untrue, evidence: [], rewrite: "" })));
    expect(e).toContain("evidence: needs");
    expect(e).toContain("rewrite: empty");
  });
  test("duplicate needs the other copy, somewhere else than the quote", () => {
    expect(validate(dir, answer(duplicate)).findings).toHaveLength(1);
    expect(errorsOf(validate(dir, answer({ ...duplicate, evidence: [] })))).toContain("cite the other copy");
    expect(errorsOf(validate(dir, answer({ ...duplicate, evidence: [{ path: "CONTRIBUTING.md", line: 3, text: "Run bun install" }] })))).toContain("somewhere else");
  });
  test("filler needs no evidence, and an empty rewrite means delete", () => {
    expect(validate(dir, answer(filler)).findings).toHaveLength(1);
  });
  test("a kind that is not one of the three is refused", () => {
    expect(errorsOf(validate(dir, answer({ ...untrue, kind: "wrong" })))).toContain("kind");
  });
  test("an answer with no findings list is refused as a whole", () => {
    expect(errorsOf(validate(dir, { cleared: [] }))).toContain("answer:");
  });
});

describe("only lines the change added block; untrue elsewhere warns", () => {
  const diff = [
    "diff --git a/README.md b/README.md", "index 1..2 100644", "--- a/README.md", "+++ b/README.md",
    "@@ -6,2 +6,3 @@", " reads *three* files at once.", "-old line", "+", "+This powerful tool seamlessly handles everything.",
    "diff --git a/docs/new.md b/docs/new.md", "new file mode 100644", "--- /dev/null", "+++ b/docs/new.md", "@@ -0,0 +1,2 @@", "+# New", "+-- not a header",
  ].join("\n");
  test("the diff's added lines are read by new-side line number", () => {
    const a = addedLines(diff);
    expect([...a.get("README.md")!]).toEqual([7, 8]);
    expect([...a.get("docs/new.md")!]).toEqual([1, 2]);
  });
  test("filler on an added line counts; a duplicate on old text does not; untrue on old text warns", () => {
    const v = validate(dir, answer(filler, duplicate, untrue), { added: addedLines(diff) });
    expect(v.findings.map((f) => f.kind)).toEqual(["filler"]);
    expect(v.warnings.map((f) => f.kind)).toEqual(["untrue"]);
    expect(v.outsideChange).toBe(1);
  });
  test("untrue on an added line blocks", () => {
    const added = { ...untrue, line: 8, quote: filler.quote };
    expect(validate(dir, answer(added), { added: addedLines(diff) }).findings.map((f) => f.kind)).toEqual(["untrue"]);
  });
  test("with no diff (a sweep) every kind counts", () => {
    expect(validate(dir, answer(filler, duplicate, untrue)).findings).toHaveLength(3);
  });
});

describe("dismissals", () => {
  test("a dismissed finding is dropped and counted, matched by path, quote and kind", () => {
    const v = validate(dir, answer(untrue, filler), { dismissed: [{ path: "README.md", quote: "The tool\nreads *three* files at once.", kind: "untrue", reason: "the doc means the default build" }] });
    expect(v.findings.map((f) => f.kind)).toEqual(["filler"]);
    expect(v.dismissed).toBe(1);
  });
  test("a dismissal covers a finding that quotes more or less of the same words", () => {
    const longer = { ...untrue, quote: "The tool\nreads *three* files at once." };
    expect(validate(dir, answer(longer), { dismissed: [{ path: "README.md", quote: "reads three files at once.", kind: "untrue", reason: "x" }] }).dismissed).toBe(1);
    expect(validate(dir, answer({ ...untrue, quote: "reads three files" }), { dismissed: [{ path: "README.md", quote: untrue.quote, kind: "untrue", reason: "x" }] }).dismissed).toBe(1);
  });
  test("a dismissal of another kind does not drop the finding", () => {
    expect(validate(dir, answer(untrue), { dismissed: [{ path: "README.md", quote: untrue.quote, kind: "filler", reason: "x" }] }).findings).toHaveLength(1);
  });
  test("the file needs a reason on every line; a missing file is no dismissals", () => {
    w("d1.jsonl", JSON.stringify({ path: "README.md", quote: "q", kind: "untrue", reason: "" }) + "\n");
    expect(() => readDismissed(join(dir, "d1.jsonl"))).toThrow("reason is empty");
    expect(readDismissed(join(dir, "missing.jsonl"))).toEqual([]);
  });
});

test("the answer is read from plain JSON, a fenced block, or prose around braces", () => {
  expect(parseAnswer('{"findings": []}')).toEqual({ findings: [] });
  expect(parseAnswer('Here:\n```json\n{"findings": []}\n```\n')).toEqual({ findings: [] });
  expect(parseAnswer('Result {"findings": []} done')).toEqual({ findings: [] });
  expect(() => parseAnswer("no json")).toThrow();
});

test("the command exits 1 with findings, 0 without, 2 on a bad answer", () => {
  const run = (input: string, ...a: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "check.ts"), "--repo", dir, ...a], { stdin: Buffer.from(input) }).exitCode;
  expect(run(JSON.stringify(answer(untrue)))).toBe(1);
  expect(run(JSON.stringify(answer()))).toBe(0);
  expect(run("not json")).toBe(2);
  expect(run('{"cleared": []}')).toBe(2);
});
