import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changeDiff, changeRange, gitPath } from "./check";

setDefaultTimeout(60_000);
const CHECK = join(import.meta.dir, "check.ts");
const GATE = join(import.meta.dir, "gate.ts");
const root = mkdtempSync(join(tmpdir(), "docledger-gate-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// No real `claude` can run in these tests: PATH holds only the stubs, bun and git.
const PATH = [join(root, "bin"), dirname(process.execPath), dirname(Bun.which("git")!)].join(":");
mkdirSync(join(root, "bin"));
// A stub `claude` that keeps its arguments in $STUB_ARGV and its input in $STUB_STDIN, marks that it
// ran, and prints a canned model reply: $STUB_OUT, or the file $STUB_FILE for a reply too large for
// the environment.
writeFileSync(join(root, "bin", "claude"), '#!/bin/sh\nprintf "%s\\n" "$@" > "${STUB_ARGV:-/dev/null}"\nwhile IFS= read -r l; do printf "%s\\n" "$l" >> "${STUB_STDIN:-/dev/null}"; done\n: > "$STUB_MARK"\nif [ -n "$STUB_FILE" ]; then /bin/cat "$STUB_FILE"; else printf "%s" "$STUB_OUT"; fi\n');
chmodSync(join(root, "bin", "claude"), 0o755);

const filler = { kind: "filler", path: "README.md", line: 5, quote: "This powerful tool seamlessly handles everything.", evidence: [], why: "It states no fact about the tool.", rewrite: "" };
const blocks = { findings: [filler] };
const clean = { findings: [] };

let n = 0;
/** A repository on `feature`, one commit ahead of `main`, that added a filler line to README.md. */
function repo() {
  const dir = join(root, `r${n++}`);
  mkdirSync(dir);
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { cwd: dir });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const put = (p: string, s: string) => { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), s); };
  const commit = (m: string) => { git("add", "-A"); git("commit", "-qm", m); };
  git("init", "-q", "-b", "main");
  put("README.md", "# Tool\n\nIntro line.\n");
  commit("main");
  git("switch", "-qc", "feature");
  put("README.md", "# Tool\n\nIntro line.\n\nThis powerful tool seamlessly handles everything.\n");
  commit("feature");
  return { dir, git, put, commit };
}

const run = (cmd: string[], cwd: string, stdin = "", env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(cmd, { cwd, stdin: Buffer.from(stdin), env: { ...process.env, PATH, ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const gateWith = (dir: string, answer: unknown, env: Record<string, string>, ...a: string[]) => run(["bun", GATE, ...a], dir, "", { STUB_MARK: join(dir, ".git", "stub-ran"), STUB_OUT: JSON.stringify({ result: JSON.stringify(answer), total_cost_usd: 0.25 }), ...env });
const gate = (dir: string, answer: unknown, ...a: string[]) => gateWith(dir, answer, {}, ...a);
const findingsOf = (r: { out: string }) => JSON.parse(r.out) as { findings: { path: string; kind: string }[]; outsideChange: number; refused: unknown[] };

describe("the gate", () => {
  test("blocks on a finding in the change, passes a clean answer, and prints the cost", () => {
    const g = repo();
    const r = gate(g.dir, blocks, "--base", "main");
    expect(existsSync(join(g.dir, ".git", "stub-ran"))).toBe(true);
    expect(r.code).toBe(1);
    expect(r.out).toContain("cost: $0.25");
    expect(gate(g.dir, clean, "--base", "main").code).toBe(0);
  });
  test("a finding outside the change does not block", () => {
    const g = repo();
    const r = gate(g.dir, { findings: [{ ...filler, line: 3, quote: "Intro line." }] }, "--base", "main", "--json");
    expect(r.code).toBe(0);
    expect(findingsOf(r)).toMatchObject({ findings: [], outsideChange: 1 });
  });
  test("the added lines are taken from the merge base, not from the base's tip", () => {
    const g = repo();
    g.git("switch", "-q", "main");
    g.put("README.md", "# Tool\n\nIntro line.\n\nThis powerful tool seamlessly handles everything.\n");
    g.commit("main gains the same text");
    g.git("switch", "-q", "feature");
    expect(gate(g.dir, blocks, "--base", "main").code).toBe(1);
  });
  test("an answer it cannot read exits 2", () => {
    const g = repo();
    const reply = (out: string) => run(["bun", GATE, "--base", "main"], g.dir, "", { STUB_MARK: join(g.dir, ".git", "stub-ran"), STUB_OUT: out });
    expect(reply("not json").code).toBe(2);
    expect(reply(JSON.stringify({ result: "no answer here" })).code).toBe(2);
    expect(reply(JSON.stringify({ result: JSON.stringify({ cleared: [] }) })).code).toBe(2);
  });
  test("a dismissal in the repository clears its finding", () => {
    const g = repo();
    g.put(".docledger-dismissed.jsonl", JSON.stringify({ path: filler.path, quote: filler.quote, kind: filler.kind, reason: "the owner keeps it" }) + "\n");
    g.commit("dismiss");
    expect(gate(g.dir, blocks, "--base", "main").code).toBe(0);
  });
  test("an empty change is no change, with no model call", () => {
    const g = repo();
    const r = gate(g.dir, blocks, "--base", "feature");
    expect(r.code).toBe(0);
    expect(r.out).toContain("no change");
    expect(existsSync(join(g.dir, ".git", "stub-ran"))).toBe(false);
  });
  test("without --base it uses origin/HEAD, and exits 2 when there is none", () => {
    const g = repo();
    const none = gate(g.dir, clean);
    expect(none.code).toBe(2);
    expect(none.err).toContain("origin/HEAD is not set");
    g.git("update-ref", "refs/remotes/origin/main", "main");
    g.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(gate(g.dir, blocks).code).toBe(1);
  });
  test("--base=main is read, and an unknown flag exits 2", () => {
    const g = repo();
    expect(gate(g.dir, blocks, "--base=main").code).toBe(1);
    expect(gate(g.dir, blocks, "--base", "main", "--bogus=1").code).toBe(2);
  });
  test("the reader gets exactly the read-only tools and the git dir", () => {
    const g = repo();
    const argv = join(g.dir, ".git", "argv");
    gateWith(g.dir, clean, { STUB_ARGV: argv }, "--base", "main");
    expect(readFileSync(argv, "utf8").trim().split("\n")).toEqual(["-p", "--output-format", "json", "--restricted", "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--allowedTools", "Read,Grep,Glob", "--add-dir", g.git("rev-parse", "--absolute-git-dir")]);
  });
  test("a large report reaches a pipe in full", () => {
    const g = repo();
    const many = { findings: Array.from({ length: 300 }, (_, i) => ({ ...filler, quote: `Not in the file ${i}.`, why: "x".repeat(10000) })) };
    const reply = join(g.dir, ".git", "reply.json");
    writeFileSync(reply, JSON.stringify({ result: JSON.stringify(many), total_cost_usd: 0.25 }));
    const r = run(["bun", GATE, "--base", "main", "--json"], g.dir, "", { STUB_MARK: join(g.dir, ".git", "stub-ran"), STUB_FILE: reply });
    expect(r.code).toBe(0);
    expect(r.out.length).toBeGreaterThan(2_000_000);
    expect(findingsOf(r).refused).toHaveLength(300);
  });
});

describe("git configuration and the environment cannot change the added lines", () => {
  test("color", () => {
    const g = repo();
    g.git("config", "color.ui", "always");
    g.git("config", "color.diff", "always");
    expect(gate(g.dir, blocks, "--base", "main").code).toBe(1);
  });
  test("diff.suppressBlankEmpty", () => {
    const g = repo();
    g.git("config", "diff.suppressBlankEmpty", "true");
    expect(changeDiff(g.dir, "main", "HEAD")).not.toMatch(/\n\n/); // the reader's diff keeps the space of an empty context line
    expect(gate(g.dir, blocks, "--base", "main").code).toBe(1);
  });
  test("attributes and text conversion, on disk or in HEAD", () => {
    const g = repo();
    const attrs = join(g.dir, ".git", "info", "attributes");
    mkdirSync(dirname(attrs), { recursive: true });
    writeFileSync(attrs, "*.md diff=bin\n");
    g.git("config", "diff.bin.binary", "true");
    expect(gate(g.dir, blocks, "--base", "main").code).toBe(1);
    writeFileSync(attrs, "*.md diff=empty\n");
    g.git("config", "diff.empty.textconv", "true");
    expect(gate(g.dir, blocks, "--base", "main").code).toBe(1);
    g.put(".gitattributes", "*.md -diff\n");
    g.commit("attributes");
    expect(gate(g.dir, blocks, "--base", "main").code).toBe(1);
  });
  test("a renamed file counts as added in full, whatever diff.renames says", () => {
    const g = repo();
    g.put("docs/old.md", `# Old\n\n${filler.quote}\n`);
    g.commit("old page");
    g.git("branch", "-f", "main", "HEAD");
    g.git("mv", "docs/old.md", "docs/new.md");
    g.commit("rename");
    g.git("config", "diff.renames", "true");
    const r = gate(g.dir, { findings: [{ ...filler, path: "docs/new.md", line: 3 }] }, "--base", "main", "--json");
    expect(findingsOf(r).findings).toMatchObject([{ path: "docs/new.md" }]);
  });
  test("file names with quotes, backslashes, tabs, newlines, spaces and non-ASCII letters", () => {
    const g = repo();
    const names = ['q"uote.md', "back\\slash.md", "ta\tb.md", "new\nline.md", "sp ace.md", "żółw.md", "trail .md"];
    names.forEach((p, i) => g.put(p, `# Page\n\nPage ${i} is a robust and powerful page for everyone.\n`));
    g.commit("names");
    const answer = { findings: names.map((p, i) => ({ ...filler, path: p, line: 3, quote: `Page ${i} is a robust and powerful page for everyone.` })) };
    const r = findingsOf(gate(g.dir, answer, "--base", "main", "--json"));
    expect(r.outsideChange).toBe(0);
    expect(r.findings.map((f) => f.path).sort()).toEqual([...names].sort());
    expect(gitPath('"b/q\\"uote.md"')).toBe('b/q"uote.md');
    expect(gitPath('"b/\\303\\274.md"')).toBe("b/ü.md");
    expect(gitPath("b/sp ace.md\t")).toBe("b/sp ace.md");
  });
  test("pathspec and patch variables", () => {
    const g = repo();
    const env = { GIT_LITERAL_PATHSPECS: "1", GIT_ICASE_PATHSPECS: "1", GIT_DIFF_OPTS: "--unified=0" };
    const plain = run(["bun", CHECK, "--repo", g.dir, "--print-diff", "--base", "main"], g.dir).out;
    expect(run(["bun", CHECK, "--repo", g.dir, "--print-diff", "--base", "main"], g.dir, "", env).out).toBe(plain);
    expect(gateWith(g.dir, blocks, env, "--base", "main").code).toBe(1);
  });
});

describe("the checker's command line", () => {
  test("--print-diff prints the diff from the merge base, in full on a pipe, and needs --base", () => {
    const g = repo();
    g.put("docs/big.md", Array.from({ length: 120000 }, (_, i) => `line ${i} of a long page`).join("\n") + "\n");
    g.commit("big");
    const printed = run(["bun", CHECK, "--repo", g.dir, "--print-diff", "--base", "main"], g.dir).out;
    expect(printed.length).toBeGreaterThan(2_000_000);
    expect(printed).toBe(changeDiff(g.dir, changeRange(g.dir, "main").mergeBase, "HEAD"));
    expect(run(["bun", CHECK, "--repo", g.dir, "--print-diff"], g.dir).code).toBe(2);
  });
  test("runs by name through a symlink, as `bun link` installs it, from another directory", () => {
    const g = repo();
    symlinkSync(CHECK, join(root, "bin", "docledger-check"));
    expect(run(["docledger-check", "--repo", g.dir], root, JSON.stringify(clean)).code).toBe(0);
    expect(readFileSync(CHECK, "utf8").startsWith("#!/usr/bin/env bun\n")).toBe(true);
  });
});
