import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addedLines, changeDiff, checkAt, dismissedAt, gitPath, readReceipt, receiptPath, relativePath, rootForms, stamp, writeReceipt } from "./check";

setDefaultTimeout(60_000);
const CHECK = join(import.meta.dir, "check.ts");
const GATE = join(import.meta.dir, "gate.ts");
const root = mkdtempSync(join(tmpdir(), "docledger-receipt-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// No real `claude` can run in these tests: PATH holds only the stubs, bun and git.
const PATH = [join(root, "bin"), dirname(process.execPath), dirname(Bun.which("git")!)].join(":");
mkdirSync(join(root, "bin"));
// A stub `claude` that keeps its arguments in $STUB_ARGV, its process ID in $STUB_PID, its input in $STUB_STDIN, marks that it ran, runs $STUB_RUN as if during
// the model call, and prints a canned model reply: $STUB_OUT, or the file $STUB_FILE for a reply too large
// for the environment.
writeFileSync(join(root, "bin", "claude"), '#!/bin/sh\nprintf "%s\\n" "$@" > "${STUB_ARGV:-/dev/null}"\necho $$ > "${STUB_PID:-/dev/null}"\nwhile IFS= read -r l; do printf "%s\\n" "$l" >> "${STUB_STDIN:-/dev/null}"; done\n: > "$STUB_MARK"\n[ -n "$STUB_RUN" ] && /bin/sh -c "$STUB_RUN"\nif [ -n "$STUB_FILE" ]; then /bin/cat "$STUB_FILE"; else printf "%s" "$STUB_OUT"; fi\n');
chmodSync(join(root, "bin", "claude"), 0o755);

const filler = { kind: "filler", path: "README.md", line: 5, quote: "This powerful tool seamlessly handles everything.", evidence: [], why: "It states no fact about the tool.", rewrite: "" };
const untrue = { kind: "untrue", path: "README.md", line: 5, quote: filler.quote, evidence: [{ path: "src/a.ts", line: 1, text: "export const FILES = 2;" }], why: "FILES is 2.", rewrite: "The tool reads two files." };
const blocks = { findings: [filler] };
const clean = { findings: [] };
const dismissal = (f: { path: string; quote: string; kind: string }) => JSON.stringify({ path: f.path, quote: f.quote, kind: f.kind, reason: "the owner keeps it" }) + "\n";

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
/** `repo()` with `src/a.ts` on main, for findings that cite evidence. */
function withCode() {
  const g = repo();
  g.git("switch", "-q", "main");
  g.put("src/a.ts", "export const FILES = 2;\n");
  g.commit("code");
  g.git("switch", "-q", "feature");
  g.git("rebase", "-q", "main");
  return g;
}

const run = (cmd: string[], cwd: string, stdin = "", env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(cmd, { cwd, stdin: Buffer.from(stdin), env: { ...process.env, PATH, ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const check = (dir: string, answer: unknown, ...a: string[]) => run(["bun", CHECK, "--repo", dir, ...a], dir, typeof answer === "string" ? answer : JSON.stringify(answer));
const gate = (dir: string, answer: unknown, ...a: string[]) => gateWith(dir, answer, {}, ...a);
// The stub runs in the reader's snapshot. $STUB_REPO names the repository under review.
const gateWith = (dir: string, answer: unknown, env: Record<string, string>, ...a: string[]) => run(["bun", GATE, ...a], dir, "", { STUB_MARK: join(dir, ".git", "stub-ran"), STUB_REPO: dir, STUB_OUT: JSON.stringify({ result: JSON.stringify(answer), total_cost_usd: 0.25 }), ...env });
const verify = (dir: string, ...a: string[]) => run(["bun", CHECK, "--verify-receipt", "--repo", dir, ...a], root);
const verdict = (dir: string, ...a: string[]) => { const r = verify(dir, "--json", ...a); return { code: r.code, out: JSON.parse(r.out), err: r.err }; };
/** A receipt as the writers make it, through `checkAt`, with no model call. */
const write = (dir: string, base: string, answer: unknown) => { const s = stamp(dir, base); return writeReceipt(dir, s, answer, checkAt(dir, s, answer, dismissedAt(dir, s.head))); };
const review = (dir: string, answer: unknown) => write(dir, "main", answer);

describe("the checker writes a receipt with --receipt", () => {
  test("after an answer it can read, with the change pinned and the parsed answer, on exit 1 too", () => {
    const g = repo();
    const r = check(g.dir, "Answer:\n```json\n" + JSON.stringify(blocks) + "\n```\n", "--receipt", "--base", "main");
    expect(r.code).toBe(1);
    const rc = readReceipt(g.dir)!;
    expect(receiptPath(g.dir)).toBe(join(realpathSync(g.dir), ".git", "docledger-receipt.json"));
    expect(rc).toMatchObject({ version: 1, base: "main", mergeBase: g.git("rev-parse", "main"), head: g.git("rev-parse", "HEAD"), answer: blocks, refused: [] });
    expect(rc.diffHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
  test("the diff of --print-diff is accepted, under any color setting; another diff file is refused", () => {
    const g = repo();
    g.git("config", "color.ui", "always");
    const d = join(g.dir, ".git", "docledger.diff");
    const p = run(["bun", CHECK, "--repo", g.dir, "--print-diff", "--base", "main"], g.dir);
    expect(p.code).toBe(0);
    writeFileSync(d, p.out);
    expect(check(g.dir, clean, "--diff", d, "--receipt", "--base", "main").code).toBe(0);
    writeFileSync(d, g.git("diff", "main...HEAD"));
    const r = check(g.dir, clean, "--diff", d, "--receipt", "--base", "main");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--print-diff --base main");
  });
  test("a tracked file that differs from HEAD, staged or not, gets no receipt; an untracked file is fine", () => {
    const g = repo();
    g.put("README.md", "# Tool\n\nIntro line.\n");
    let r = check(g.dir, clean, "--receipt", "--base", "main");
    expect(r.code).toBe(2);
    expect(r.err).toContain("Commit or stash");
    g.git("add", "README.md");
    expect(check(g.dir, clean, "--receipt", "--base", "main").code).toBe(2);
    expect(existsSync(receiptPath(g.dir))).toBe(false);
    g.git("reset", "-q", "--hard");
    g.put("scratch.txt", "untracked\n");
    expect(check(g.dir, clean, "--receipt", "--base", "main").code).toBe(0);
    expect(existsSync(receiptPath(g.dir))).toBe(true);
  });
  test("an edit hidden by assume-unchanged or skip-worktree is still refused", () => {
    for (const bit of ["--assume-unchanged", "--skip-worktree"]) {
      const g = repo();
      g.git("update-index", bit, "README.md");
      g.put("README.md", "# Tool\n\nIntro line.\n");
      const r = check(g.dir, clean, "--receipt", "--base", "main");
      expect(r.code).toBe(2);
      expect(r.err).toContain("README.md");
      expect(existsSync(receiptPath(g.dir))).toBe(false);
      expect(readdirSync(join(g.dir, ".git")).filter((f) => f.startsWith("docledger-index"))).toEqual([]);
    }
  });
  test("an edit hidden by an fsmonitor hook that reports no change is still refused", () => {
    const g = repo();
    const hook = join(g.dir, ".git", "fsmonitor.sh");
    writeFileSync(hook, '#!/bin/sh\nprintf "token\\0"\n');
    chmodSync(hook, 0o755);
    g.git("config", "core.fsmonitor", hook);
    g.git("status", "--porcelain");
    g.put("README.md", "# Tool\n\nIntro line.\n");
    // The hook is live: plain git status no longer sees the edit.
    expect(g.git("status", "--porcelain", "--untracked-files=no")).toBe("");
    const r = check(g.dir, clean, "--receipt", "--base", "main");
    expect(r.code).toBe(2);
    expect(r.err).toContain("README.md");
  });
  test("an answer it cannot read exits 2 and writes no receipt; --receipt needs --base", () => {
    const g = repo();
    expect(check(g.dir, '{"cleared": []}', "--receipt", "--base", "main").code).toBe(2);
    expect(check(g.dir, clean, "--receipt").code).toBe(2);
    expect(existsSync(receiptPath(g.dir))).toBe(false);
  });
  test("an empty change gets no receipt, and a base that moves with HEAD exits 2", () => {
    const g = repo();
    g.git("branch", "same", "HEAD");
    const r = check(g.dir, clean, "--receipt", "--base", "same");
    expect(r.code).toBe(0);
    expect(r.out).toContain("no change");
    expect(existsSync(receiptPath(g.dir))).toBe(false);
    for (const b of ["HEAD", "HEAD~1", "feature"]) {
      const x = check(g.dir, clean, "--receipt", "--base", b);
      expect(x.code).toBe(2);
      expect(x.err).toContain("moves with HEAD");
    }
    expect(existsSync(receiptPath(g.dir))).toBe(false);
    expect(check(g.dir, clean, "--receipt", "--base").code).toBe(2);
  });
  test("evidence that is not in HEAD is refused by the writer, so the verifier agrees", () => {
    const g = withCode();
    g.put(".gitignore", "ignored.txt\n");
    g.commit("ignore");
    g.put("notes.txt", "export const FILES = 2;\n");
    g.put("ignored.txt", "export const FILES = 2;\n");
    const answer = { findings: [{ ...untrue, evidence: [{ path: "notes.txt", line: 1, text: "export const FILES = 2;" }] }, { ...untrue, evidence: [{ path: "ignored.txt", line: 1, text: "export const FILES = 2;" }] }] };
    expect(check(g.dir, answer, "--receipt", "--base", "main").code).toBe(0);
    expect(readReceipt(g.dir)!.refused).toEqual([0, 1]);
    expect(verdict(g.dir)).toMatchObject({ code: 0, out: { status: "checked", findings: [] } });
  });
});

describe("the gate writes a receipt", () => {
  test("after the model answers, with the change it reviewed", () => {
    const g = repo();
    const r = gate(g.dir, blocks, "--base", "main");
    expect(existsSync(join(g.dir, ".git", "stub-ran"))).toBe(true);
    expect(r.code).toBe(1);
    expect(r.out).toContain("cost: $0.25");
    expect(readReceipt(g.dir)).toMatchObject({ version: 1, base: "main", head: g.git("rev-parse", "HEAD"), answer: blocks });
    expect(verify(g.dir).code).toBe(1);
  });
  test("not on exit 2", () => {
    const g = repo();
    const reply = (out: string) => run(["bun", GATE, "--base", "main"], g.dir, "", { STUB_MARK: join(g.dir, ".git", "stub-ran"), STUB_OUT: out });
    expect(reply("not json").code).toBe(2);
    expect(reply(JSON.stringify({ result: "no answer here" })).code).toBe(2);
    expect(reply(JSON.stringify({ result: JSON.stringify({ cleared: [] }) })).code).toBe(2);
    expect(existsSync(join(g.dir, ".git", "stub-ran"))).toBe(true);
    expect(existsSync(receiptPath(g.dir))).toBe(false);
  });
  test("refuses a tracked file that differs from HEAD, before the model call", () => {
    const g = repo();
    g.put("README.md", "# Tool\n\nIntro line.\n");
    const r = gate(g.dir, clean, "--base", "main");
    expect(r.code).toBe(2);
    expect(r.err).toContain("Commit or stash");
    expect(existsSync(join(g.dir, ".git", "stub-ran"))).toBe(false);
  });
  test("without --base it uses origin/HEAD, and exits 2 when there is none", () => {
    const g = repo();
    const none = gate(g.dir, clean);
    expect(none.code).toBe(2);
    expect(none.err).toContain("origin/HEAD is not set");
    g.git("update-ref", "refs/remotes/origin/main", "main");
    g.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(gate(g.dir, clean).code).toBe(0);
    expect(readReceipt(g.dir)!.base).toBe("refs/remotes/origin/main");
  });
  test("a re-run on the same HEAD replaces a stale receipt", () => {
    const g = withCode();
    review(g.dir, { findings: [untrue] });
    g.git("switch", "-q", "main");
    g.put("src/a.ts", "// a\n// b\n// c\n// d\n// e\nexport const FILES = 2;\n");
    g.commit("move the line");
    g.git("switch", "-q", "feature");
    g.git("rebase", "-q", "main");
    expect(verify(g.dir).out).toContain("no longer check against HEAD");
    expect(gate(g.dir, { findings: [untrue] }, "--base", "main").code).toBe(0);
    expect(verdict(g.dir)).toMatchObject({ code: 0, out: { status: "checked" } });
  });
  test("--base=main is read, and an unknown flag exits 2", () => {
    const g = repo();
    expect(gate(g.dir, blocks, "--base=main").code).toBe(1);
    expect(gate(g.dir, blocks, "--base", "main", "--bogus=1").code).toBe(2);
  });
});

describe("--verify-receipt", () => {
  test("passes a reviewed change with no blocking finding", () => {
    const g = repo();
    review(g.dir, clean);
    const r = verify(g.dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain("receipt matches main...HEAD");
  });
  test("blocks on a finding of the stored answer", () => {
    const g = repo();
    review(g.dir, blocks);
    expect(verdict(g.dir)).toMatchObject({ code: 1, out: { status: "checked", findings: [{ kind: "filler", path: "README.md", line: 5 }] } });
  });
  test("blocks with no receipt, and names the command to run", () => {
    const g = repo();
    for (const r of [verify(g.dir, "--base", "main"), verify(g.dir)]) {
      expect(r.code).toBe(1);
      expect(r.out).toContain("no receipt at");
      expect(r.out).toContain("docledger-gate --base");
    }
  });
  test("blocks on a stale receipt: the diff changed after the review", () => {
    const g = repo();
    review(g.dir, clean);
    g.put("docs/new.md", "# New\n");
    g.commit("more");
    const r = verify(g.dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("receipt is stale");
    expect(r.out).toContain("docledger-gate --base main");
  });
  test("a receipt for a narrower base is stale against the gate's own base", () => {
    const g = repo();
    g.put("docs/second.md", "# Second\n");
    g.commit("second");
    write(g.dir, g.git("rev-parse", "HEAD~1"), clean);
    expect(verify(g.dir).code).toBe(0);
    const r = verify(g.dir, "--base", "main");
    expect(r.code).toBe(1);
    expect(r.out).toContain("receipt is stale");
  });
  test("a dismissal committed after the review clears its finding, with no new review", () => {
    const g = repo();
    review(g.dir, blocks);
    g.put(".docledger-dismissed.jsonl", dismissal(filler));
    g.commit("dismiss");
    expect(readReceipt(g.dir)!.head).not.toBe(g.git("rev-parse", "HEAD"));
    expect(verdict(g.dir)).toMatchObject({ code: 0, out: { status: "checked", findings: [], dismissed: 1 } });
  });
  test("an empty diff is no change, receipt or not", () => {
    const g = repo();
    g.git("branch", "same", "HEAD");
    const r = verify(g.dir, "--base", "same");
    expect(r.code).toBe(0);
    expect(r.out).toContain("no change");
  });
  test("cannot run: unknown format version, unreadable receipt, unreadable dismissals, no git repository, a base that does not resolve", () => {
    const g = repo();
    review(g.dir, clean);
    writeFileSync(receiptPath(g.dir), JSON.stringify({ ...readReceipt(g.dir), version: 99 }));
    expect(verify(g.dir).err).toContain("format version 99 is unknown");
    expect(verify(g.dir).code).toBe(2);
    writeFileSync(receiptPath(g.dir), "{ not json");
    expect(verify(g.dir).code).toBe(2);
    review(g.dir, clean);
    const noBase = verify(g.dir, "--base", "origin/main");
    expect(noBase.code).toBe(2);
    expect(noBase.err).toContain("origin/main");
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(verify(plain).code).toBe(2);
  });
  test("a committed dismissals file that cannot be read exits 2", () => {
    const g = repo();
    review(g.dir, clean);
    g.put(".docledger-dismissed.jsonl", "not json\n");
    g.commit("bad dismissal");
    const r = verify(g.dir);
    expect(r.code).toBe(2);
    expect(r.err).toContain(".docledger-dismissed.jsonl:1: not JSON");
  });
  test("a stored answer that is not one {findings} object exits 2", () => {
    const g = repo();
    review(g.dir, clean);
    writeFileSync(receiptPath(g.dir), JSON.stringify({ ...readReceipt(g.dir), answer: { cleared: [] } }));
    const r = verify(g.dir);
    expect(r.code).toBe(2);
    expect(r.err).toContain("answer: expected one JSON object");
  });
  test("a finding outside the change does not block: verify uses the diff's added lines", () => {
    const g = repo();
    review(g.dir, { findings: [{ ...filler, line: 3, quote: "Intro line." }] });
    expect(verdict(g.dir)).toMatchObject({ code: 0, out: { findings: [], outsideChange: 1 } });
  });
  test("the added lines are taken from the merge base, not from the base's tip", () => {
    const g = repo();
    review(g.dir, blocks);
    g.git("switch", "-q", "main");
    g.put("README.md", "# Tool\n\nIntro line.\n\nThis powerful tool seamlessly handles everything.\n");
    g.commit("main gains the same text");
    g.git("switch", "-q", "feature");
    expect(verdict(g.dir)).toMatchObject({ code: 1, out: { status: "checked", findings: [{ kind: "filler" }] } });
  });
  test("uncommitted work cannot clear a finding: verify reads HEAD", () => {
    const g = repo();
    review(g.dir, blocks);
    g.put("README.md", "# Tool\n\nIntro line.\n");
    expect(verify(g.dir).code).toBe(1);
    rmSync(join(g.dir, "README.md"));
    expect(verify(g.dir).code).toBe(1);
  });
  test("an uncommitted dismissal does not clear a finding, and no HEAD-reading mode takes --dismissed", () => {
    const g = repo();
    review(g.dir, blocks);
    const d = join(root, "dismissed-" + Math.random().toString(36).slice(2) + ".jsonl");
    writeFileSync(join(g.dir, ".docledger-dismissed.jsonl"), dismissal(filler));
    writeFileSync(d, dismissal(filler));
    const hinted = verify(g.dir);
    expect(hinted.code).toBe(1);
    expect(hinted.err).toContain("Only a committed dismissal counts");
    const v = verify(g.dir, "--dismissed", d);
    expect(v.code).toBe(2);
    expect(v.err).toContain("--dismissed FILE is for a check of the working tree");
    rmSync(join(g.dir, ".docledger-dismissed.jsonl"));
    const before = readFileSync(receiptPath(g.dir), "utf8");
    const w = check(g.dir, blocks, "--receipt", "--base", "main", "--dismissed", d);
    expect(w.code).toBe(2);
    expect(w.err).toContain("--dismissed FILE is for a check of the working tree");
    expect(check(g.dir, blocks, "--print-diff", "--base", "main", "--dismissed", d).code).toBe(2);
    const gr = gate(g.dir, blocks, "--base", "main", "--dismissed", d);
    expect(gr.code).toBe(2);
    expect(gr.err).toContain("--dismissed FILE is for a check of the working tree");
    expect(existsSync(join(g.dir, ".git", "stub-ran"))).toBe(false);
    expect(readFileSync(receiptPath(g.dir), "utf8")).toBe(before);
  });
  test("a moved base, and a rebase onto it, leave the receipt valid: the hash is taken from the merge base", () => {
    const g = repo();
    review(g.dir, blocks);
    expect(readReceipt(g.dir)!.mergeBase).toBe(g.git("rev-parse", "main"));
    g.git("switch", "-q", "main");
    g.put("docs/other.md", "# Other\n");
    g.commit("main moves");
    g.git("switch", "-q", "feature");
    expect(verify(g.dir).code).toBe(1);
    expect(verify(g.dir).out).toContain("receipt matches main...HEAD");
    g.git("rebase", "-q", "main");
    expect(verify(g.dir).out).toContain("receipt matches main...HEAD");
  });
  test("verify uses the base that the receipt records when no --base is given", () => {
    const g = repo();
    g.git("switch", "-qc", "trunk", "main");
    g.put("docs/trunk.md", "# Trunk\n");
    g.commit("trunk");
    g.git("switch", "-q", "feature");
    g.git("rebase", "-q", "trunk");
    write(g.dir, "trunk", clean);
    const r = verify(g.dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain("receipt matches trunk...HEAD");
  });
  test("a base that moves with HEAD is refused; --base needs a value; --base=REF is read; an unknown flag exits 2", () => {
    const g = repo();
    review(g.dir, clean);
    for (const b of ["HEAD", "@", "HEAD~1", "HEAD^", "feature", "refs/heads/feature", "main~0"]) {
      const r = verify(g.dir, "--base", b);
      expect(r.code).toBe(2);
      expect(r.err).toContain("moves with HEAD");
    }
    expect(verify(g.dir, "--base", g.git("rev-parse", "main")).code).toBe(0);
    expect(verify(g.dir, "--base").code).toBe(2);
    expect(verify(g.dir, "--base", "--json").code).toBe(2);
    expect(verify(g.dir, "--base=HEAD").code).toBe(2);
    expect(verify(g.dir, "--base=main").code).toBe(0);
    expect(verify(g.dir, "--bogus=1").code).toBe(2);
  });
  test("an evidence file edited in the working tree does not change the verdict", () => {
    const g = withCode();
    review(g.dir, { findings: [untrue] });
    g.put("src/a.ts", "export const FILES = 3;\n");
    expect(verdict(g.dir)).toMatchObject({ code: 1, out: { status: "checked", findings: [{ kind: "untrue" }] } });
  });
  test("the copy search reads HEAD: a copy deleted in the working tree still makes a duplicate", () => {
    const g = repo();
    g.put("docs/copy.md", `# Copy\n\n${filler.quote}\n`);
    g.commit("copy");
    review(g.dir, blocks);
    rmSync(join(g.dir, "docs/copy.md"));
    expect(verdict(g.dir).out).toMatchObject({ status: "checked", findings: [{ kind: "duplicate", evidence: [{ path: "docs/copy.md" }] }] });
  });
  test("an uncommitted symlink at the finding's path does not get the finding refused", () => {
    const g = repo();
    review(g.dir, blocks);
    writeFileSync(join(root, "outside.md"), "# Outside\n");
    rmSync(join(g.dir, "README.md"));
    symlinkSync(join(root, "outside.md"), join(g.dir, "README.md"));
    expect(verdict(g.dir)).toMatchObject({ code: 1, out: { status: "checked", findings: [{ kind: "filler" }] } });
  });
  test("a rebase that moves the evidence of an accepted finding makes the receipt stale", () => {
    const g = withCode();
    review(g.dir, { findings: [untrue] });
    g.git("switch", "-q", "main");
    g.put("src/a.ts", "// a\n// b\n// c\n// d\n// e\nexport const FILES = 2;\n");
    g.commit("move the line");
    g.git("switch", "-q", "feature");
    g.git("rebase", "-q", "main");
    const r = verify(g.dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("no longer check against HEAD");
  });
  test("a lost item that a committed dismissal covers does not make the receipt stale", () => {
    const g = withCode();
    review(g.dir, { findings: [untrue] });
    g.git("switch", "-q", "main");
    g.put("src/a.ts", "// a\n// b\n// c\n// d\n// e\nexport const FILES = 2;\n");
    g.commit("move the line");
    g.git("switch", "-q", "feature");
    g.git("rebase", "-q", "main");
    g.put(".docledger-dismissed.jsonl", dismissal(untrue));
    g.commit("dismiss");
    expect(verdict(g.dir)).toMatchObject({ code: 0, out: { status: "checked", findings: [] } });
  });
  test("a lost item on a file that the diff does not touch cannot block, so the receipt holds", () => {
    const g = withCode();
    g.git("switch", "-q", "main");
    g.put("docs/old.md", "# Old\n\nThe tool reads three files.\n");
    g.commit("old page");
    g.git("switch", "-q", "feature");
    g.git("rebase", "-q", "main");
    review(g.dir, { findings: [{ ...untrue, path: "docs/old.md", line: 3, quote: "The tool reads three files." }] });
    expect(verdict(g.dir)).toMatchObject({ code: 0, out: { status: "checked", warnings: [{ path: "docs/old.md" }] } });
    g.git("switch", "-q", "main");
    g.put("src/a.ts", "// a\n// b\n// c\n// d\n// e\nexport const FILES = 2;\n");
    g.commit("move the line");
    g.git("switch", "-q", "feature");
    g.git("rebase", "-q", "main");
    expect(verdict(g.dir)).toMatchObject({ code: 0, out: { status: "checked", warnings: [] } });
  });
  test("an item the review refused stays refused, and the receipt still holds", () => {
    const g = repo();
    review(g.dir, { findings: [filler, { ...filler, kind: "wrong" }] });
    expect(readReceipt(g.dir)!.refused).toEqual([1]);
    expect(verdict(g.dir)).toMatchObject({ code: 1, out: { status: "checked", findings: [{ kind: "filler" }] } });
  });
  test("git configuration cannot hide the added lines", () => {
    const g = repo();
    review(g.dir, blocks);
    g.git("config", "color.ui", "always");
    g.git("config", "color.diff", "always");
    expect(verify(g.dir).code).toBe(1);
  });
  test("diff.suppressBlankEmpty does not shift the added lines", () => {
    const g = repo();
    review(g.dir, blocks);
    g.git("config", "diff.suppressBlankEmpty", "true");
    expect(changeDiff(g.dir, "main", "HEAD")).not.toMatch(/\n\n/); // the reader's diff keeps the space of an empty context line
    expect(verdict(g.dir)).toMatchObject({ code: 1, out: { status: "checked", findings: [{ kind: "filler" }] } });
  });
  test("an empty line in a hunk is context", () => {
    const diff = ["diff --git a/R.md b/R.md", "--- a/R.md", "+++ b/R.md", "@@ -1,3 +1,5 @@", " # Tool", "", " Intro line.", "+", "+New."].join("\n");
    expect([...addedLines(diff).get("R.md")!]).toEqual([4, 5]);
  });
  test("attributes and text conversion cannot hide the added lines", () => {
    const g = repo();
    review(g.dir, blocks);
    const attrs = join(g.dir, ".git", "info", "attributes");
    mkdirSync(dirname(attrs), { recursive: true });
    g.put(".gitattributes", "*.md -diff\n");
    expect(verify(g.dir).code).toBe(1);
    rmSync(join(g.dir, ".gitattributes"));
    writeFileSync(attrs, "*.md diff=bin\n");
    g.git("config", "diff.bin.binary", "true");
    expect(verify(g.dir).code).toBe(1);
    writeFileSync(attrs, "*.md diff=empty\n");
    g.git("config", "diff.empty.textconv", "true");
    expect(verify(g.dir).code).toBe(1);
  });
  test("a .gitattributes that HEAD holds cannot hide the added lines", () => {
    const g = repo();
    g.put(".gitattributes", "*.md -diff\n");
    g.commit("attributes");
    review(g.dir, blocks);
    expect(verify(g.dir).code).toBe(1);
  });
  test("a renamed file counts as added in full, whatever diff.renames says", () => {
    const g = repo();
    g.put("docs/old.md", `# Old\n\n${filler.quote}\n`);
    g.commit("old page");
    g.git("branch", "-f", "main", "HEAD");
    g.git("mv", "docs/old.md", "docs/new.md");
    g.commit("rename");
    review(g.dir, { findings: [{ ...filler, path: "docs/new.md", line: 3 }] });
    g.git("config", "diff.renames", "true");
    expect(verdict(g.dir)).toMatchObject({ code: 1, out: { findings: [{ path: "docs/new.md" }] } });
  });
  test("file names with quotes, backslashes, tabs, newlines, spaces and non-ASCII letters", () => {
    const g = repo();
    const names = ['q"uote.md', "back\\slash.md", "ta\tb.md", "new\nline.md", "sp ace.md", "żółw.md", "trail .md"];
    names.forEach((p, i) => g.put(p, `# Page\n\nPage ${i} is a robust and powerful page for everyone.\n`));
    g.commit("names");
    const answer = { findings: names.map((p, i) => ({ ...filler, path: p, line: 3, quote: `Page ${i} is a robust and powerful page for everyone.` })) };
    review(g.dir, answer);
    expect(verdict(g.dir)).toMatchObject({ code: 1, out: { outsideChange: 0 } });
    expect(verdict(g.dir).out.findings.map((f: { path: string }) => f.path).sort()).toEqual([...names].sort());
    expect(gitPath('"b/q\\"uote.md"')).toBe('b/q"uote.md');
    expect(gitPath('"b/\\303\\274.md"')).toBe("b/ü.md");
    expect(gitPath("b/sp ace.md\t")).toBe("b/sp ace.md");
  });
  test("the diff hash does not depend on git configuration", () => {
    const g = repo();
    g.put("docs/old.md", "# Old\n\nA page that the change renames.\n");
    g.commit("old page");
    g.git("branch", "-f", "main", "HEAD");
    g.git("mv", "docs/old.md", "docs/new.md");
    g.commit("rename");
    const before = stamp(g.dir, "main").diffHash;
    const patch = changeDiff(g.dir, "main", "HEAD");
    writeFileSync(join(g.dir, ".git", "order"), "docs/old.md\ndocs/new.md\n");
    for (const [k, v] of [["diff.context", "0"], ["diff.algorithm", "patience"], ["core.abbrev", "20"], ["diff.renames", "true"], ["diff.orderFile", join(g.dir, ".git", "order")], ["diff.noprefix", "true"]]) g.git("config", k!, v!);
    // The configuration is live for plain git: the order file reorders, and noprefix drops `a/`.
    expect(g.git("diff", "--no-renames", "--name-only", "main", "HEAD").split("\n")).toEqual(["docs/old.md", "docs/new.md"]);
    expect(g.git("diff", "main", "HEAD")).not.toContain("a/docs");
    expect(changeDiff(g.dir, "main", "HEAD")).toBe(patch);
    expect(stamp(g.dir, "main").diffHash).toBe(before);
  });
  test("the patch of an edit does not depend on git configuration", () => {
    const g = repo();
    // On this edit myers, patience and histogram give different patches.
    g.put("docs/edit.md", "b\n\na\nc\na\n}\n}\n}\n");
    // On this insert the indent heuristic moves the added lines.
    g.put("docs/indent.md", "  }\n  }\na\na\n  }\n  }\n");
    // Two edits 11 lines apart: two hunks, or one when diff.interHunkContext joins them.
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    g.put("docs/hunks.md", lines.join("\n") + "\n");
    g.commit("page");
    g.git("branch", "-f", "main", "HEAD");
    g.put("docs/edit.md", "}\nb\na\n}\na\n}\n}\n\n");
    g.put("docs/indent.md", "  }\n  }\n    c\n  }\n\n  }\na\na\n  }\n  }\n");
    g.put("docs/hunks.md", lines.map((l, i) => (i === 1 || i === 13 ? l + " edited" : l)).join("\n") + "\n");
    g.commit("edit");
    const patch = changeDiff(g.dir, "main", "HEAD");
    const external = join(g.dir, ".git", "external.sh");
    writeFileSync(external, "#!/bin/sh\necho external\n");
    chmodSync(external, 0o755);
    for (const [k, v] of [["diff.context", "0"], ["diff.algorithm", "patience"], ["diff.interHunkContext", "10"], ["diff.indentHeuristic", "false"], ["diff.external", external]]) g.git("config", k!, v!);
    // The configuration is live for plain git: the external command prints the diff.
    expect(g.git("diff", "main", "HEAD")).toContain("external");
    expect(changeDiff(g.dir, "main", "HEAD")).toBe(patch);
  });
  test("the diff hash does not depend on diff.renameLimit", () => {
    const g = repo();
    for (const f of ["a", "b"]) g.put(`docs/${f}.md`, Array.from({ length: 40 }, (_, i) => `${f} line ${i}`).join("\n") + "\n");
    g.commit("pages");
    g.git("branch", "-f", "main", "HEAD");
    // Two renames with an edit each: a rename limit of 1 makes git skip inexact rename detection.
    for (const f of ["a", "b"]) { g.put(`docs/${f}2.md`, readFileSync(join(g.dir, "docs", `${f}.md`), "utf8") + "extra\n"); rmSync(join(g.dir, "docs", `${f}.md`)); }
    g.commit("rename and edit");
    const before = stamp(g.dir, "main").diffHash;
    g.git("config", "diff.renameLimit", "1");
    expect(stamp(g.dir, "main").diffHash).toBe(before);
  });
  test("runs by name through a symlink, as `bun link` installs it, from another directory", () => {
    const g = repo();
    review(g.dir, clean);
    symlinkSync(CHECK, join(root, "bin", "docledger-check"));
    expect(run(["docledger-check", "--verify-receipt", "--repo", g.dir], root).code).toBe(0);
    expect(readFileSync(CHECK, "utf8").startsWith("#!/usr/bin/env bun\n")).toBe(true);
  });
});

describe("round 3: what changes during the call, the environment, and the edges", () => {
  const GIT_T = "git -c user.name=t -c user.email=t@t -c core.hooksPath=/dev/null";
  test("an edit to the working tree during the model call writes no receipt", () => {
    const g = repo();
    // The author fixes the filler while the reader reads: the reader sees the fix and answers clean.
    const r = gateWith(g.dir, clean, { STUB_RUN: "printf '# Tool\\n\\nIntro line.\\n' > \"$STUB_REPO/README.md\"" }, "--base", "main");
    expect(existsSync(join(g.dir, ".git", "stub-ran"))).toBe(true);
    expect(r.code).toBe(2);
    expect(r.err).toContain("changed during the review");
    expect(existsSync(receiptPath(g.dir))).toBe(false);
  });
  test("a commit during the model call writes no receipt", () => {
    const g = repo();
    const r = gateWith(g.dir, clean, { STUB_RUN: `${GIT_T} -C "$STUB_REPO" commit -q --allow-empty -m moved` }, "--base", "main");
    expect(r.code).toBe(2);
    expect(r.err).toContain("HEAD moved during the review");
    expect(existsSync(receiptPath(g.dir))).toBe(false);
  });
  test("pathspec and patch variables in the environment change neither the hash nor the diff", () => {
    const g = repo();
    const env = { GIT_LITERAL_PATHSPECS: "1", GIT_ICASE_PATHSPECS: "1", GIT_DIFF_OPTS: "--unified=0" };
    const plain = run(["bun", CHECK, "--repo", g.dir, "--print-diff", "--base", "main"], g.dir).out;
    expect(run(["bun", CHECK, "--repo", g.dir, "--print-diff", "--base", "main"], g.dir, "", env).out).toBe(plain);
    expect(run(["bun", CHECK, "--repo", g.dir, "--receipt", "--base", "main"], g.dir, JSON.stringify(clean), env).code).toBe(0);
    g.put("README.md", readFileSync(join(g.dir, "README.md"), "utf8") + "\nOne more line.\n");
    g.commit("more");
    expect(run(["bun", CHECK, "--verify-receipt", "--repo", g.dir], root, "", env).code).toBe(1);
    expect(run(["bun", CHECK, "--verify-receipt", "--repo", g.dir], root, "", env).out).toContain("stale");
  });
  test("a directory named like the dismissals file stays in the hash", () => {
    const g = repo();
    review(g.dir, clean);
    g.put(".docledger-dismissed.jsonl/page.md", "# Page\n\nThis powerful page seamlessly handles everything.\n");
    g.commit("a directory of that name");
    expect(verify(g.dir).code).toBe(1);
    expect(verify(g.dir).out).toContain("stale");
  });
  test("a symlink named like the dismissals file stays in the hash", () => {
    const g = repo();
    review(g.dir, clean);
    symlinkSync("README.md", join(g.dir, ".docledger-dismissed.jsonl"));
    g.commit("a symlink of that name");
    const r = verify(g.dir);
    expect(r.code).toBe(1);
    expect(r.out).toContain("stale");
  });
  test("a large diff or report reaches a pipe in full", () => {
    const g = repo();
    g.put("docs/big.md", Array.from({ length: 120000 }, (_, i) => `line ${i} of a long page`).join("\n") + "\n");
    g.commit("big");
    const printed = run(["bun", CHECK, "--repo", g.dir, "--print-diff", "--base", "main"], g.dir).out;
    expect(printed.length).toBeGreaterThan(2_000_000);
    expect(printed).toBe(changeDiff(g.dir, stamp(g.dir, "main").mergeBase, "HEAD"));
    // Items the checker refuses fill the JSON report.
    const many = { findings: Array.from({ length: 300 }, (_, i) => ({ ...filler, quote: `Not in the file ${i}.`, why: "x".repeat(10000) })) };
    const reply = join(g.dir, ".git", "reply.json");
    writeFileSync(reply, JSON.stringify({ result: JSON.stringify(many), total_cost_usd: 0.25 }));
    const r = run(["bun", GATE, "--base", "main", "--json"], g.dir, "", { STUB_MARK: join(g.dir, ".git", "stub-ran"), STUB_FILE: reply });
    expect(r.code).toBe(0);
    expect(r.out.length).toBeGreaterThan(2_000_000);
    expect(JSON.parse(r.out).refused).toHaveLength(300);
  });
  test("an untracked file inside a submodule is fine, a hidden edit inside one is not", () => {
    const g = repo();
    const sub = join(g.dir, "sub");
    mkdirSync(sub);
    const inner = (...a: string[]) => { const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: sub }); if (r.exitCode !== 0) throw new Error(r.stderr.toString()); };
    inner("init", "-q");
    writeFileSync(join(sub, "s.md"), "# Sub\n");
    inner("add", "-A");
    inner("commit", "-qm", "sub");
    g.put(".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n');
    g.commit("submodule");
    writeFileSync(join(sub, "untracked.md"), "notes\n");
    expect(check(g.dir, clean, "--receipt", "--base", "main").code).toBe(0);
    rmSync(join(sub, "untracked.md"));
    writeFileSync(join(sub, "s.md"), "# Sub, edited\n");
    // The configuration hides the edit from plain git status.
    g.git("config", "submodule.sub.ignore", "all");
    expect(g.git("status", "--porcelain", "--untracked-files=no")).toBe("");
    const r = check(g.dir, clean, "--receipt", "--base", "main");
    expect(r.code).toBe(2);
    expect(r.err).toContain("sub");
  });
  test("a sparse checkout gets its own message", () => {
    const g = repo();
    g.put("docs/a.md", "# A\n");
    g.put("other/b.md", "# B\n");
    g.commit("two folders");
    g.git("sparse-checkout", "set", "docs");
    const r = check(g.dir, clean, "--receipt", "--base", "main");
    expect(r.code).toBe(2);
    expect(r.err).toContain("outside the sparse checkout");
    expect(r.err).toContain("other/b.md");
    expect(r.err).not.toContain("Commit or stash");
  });
  test("the diff hash keeps a submodule change, whatever diff.ignoreSubmodules says", () => {
    const g = repo();
    const blank = g.git("commit-tree", g.git("mktree"), "-m", "x");
    g.git("update-index", "--add", "--cacheinfo", `160000,${blank},sub`);
    g.git("commit", "-qm", "submodule");
    const before = stamp(g.dir, "main").diffHash;
    g.git("config", "diff.ignoreSubmodules", "all");
    expect(stamp(g.dir, "main").diffHash).toBe(before);
  });
});

/** The snapshot folders of a repository, and the worktrees git has a record of. */
const snapshots = (dir: string) => { try { return readdirSync(join(dir, ".git", "docledger-snapshots")); } catch { return []; } };
const worktrees = (g: ReturnType<typeof repo>) => g.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "));

describe("the reader reads a snapshot of HEAD", () => {
  test("an edit made and reverted during the call does not reach the reader", () => {
    const g = repo();
    const seen = join(g.dir, ".git", "seen");
    const r = gateWith(g.dir, blocks, { STUB_STDIN: `${seen}-input`, STUB_RUN: `printf 'fixed\\n' > "$STUB_REPO/README.md"; pwd > "${seen}-cwd"; /bin/cat README.md > "${seen}"; git -C "$STUB_REPO" checkout -q -- README.md` }, "--base", "main");
    expect(readFileSync(seen, "utf8")).toContain(filler.quote);
    expect(readFileSync(seen, "utf8")).not.toContain("fixed");
    expect(readFileSync(`${seen}-cwd`, "utf8")).toContain(join(".git", "docledger-snapshots"));
    // The reader is told to read the snapshot, and every path it gives is relative to it.
    const input = JSON.parse(readFileSync(`${seen}-input`, "utf8").split("\n").find((l) => l.startsWith('{"repo"'))!);
    expect(input.repo).toBe(readFileSync(`${seen}-cwd`, "utf8").trim());
    expect(r.code).toBe(1);
    expect(readReceipt(g.dir)?.head).toBe(g.git("rev-parse", "HEAD"));
  });
  test("the snapshot is gone after a pass, a block, an exit 2 and a crash of the reader", () => {
    const cases: [unknown, Record<string, string>, number][] = [[clean, {}, 0], [blocks, {}, 1], ["not an answer", {}, 2], [clean, { STUB_RUN: "kill -9 $PPID" }, 2], [clean, { STUB_RUN: "echo notes > untracked.txt" }, 0]];
    for (const [answer, env, code] of cases) {
      const g = repo();
      const r = gateWith(g.dir, answer, env, "--base", "main");
      expect(existsSync(join(g.dir, ".git", "stub-ran"))).toBe(true);
      expect(r.code).toBe(code);
      expect(snapshots(g.dir)).toEqual([]);
      expect(worktrees(g)).toHaveLength(1);
    }
  });
  test("a signal during the call removes the snapshot and stops the reader", async () => {
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
      const g = repo();
      const pidFile = join(g.dir, ".git", "stub-pid");
      const p = Bun.spawn(["bun", GATE, "--base", "main"], { cwd: g.dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH, STUB_MARK: join(g.dir, ".git", "stub-ran"), STUB_PID: pidFile, STUB_REPO: g.dir, STUB_RUN: "/bin/sleep 5", STUB_OUT: JSON.stringify({ result: JSON.stringify(clean) }) } });
      for (let i = 0; i < 200 && !existsSync(join(g.dir, ".git", "stub-ran")); i++) await Bun.sleep(25);
      expect(snapshots(g.dir)).toHaveLength(1);
      p.kill(signal);
      expect(await p.exited).toBe(code);
      expect(snapshots(g.dir)).toEqual([]);
      expect(worktrees(g)).toHaveLength(1);
      expect(existsSync(receiptPath(g.dir))).toBe(false);
      // The reader goes with the gate, not when its own work ends.
      const pid = Number(readFileSync(pidFile, "utf8"));
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      for (let i = 0; i < 60 && alive(); i++) await Bun.sleep(25);
      expect(alive()).toBe(false);
    }
  });
  test("a snapshot older than an hour is pruned; a young one, one dated in the future, and any other folder, stay", () => {
    const g = repo();
    const dir = join(g.dir, ".git", "docledger-snapshots");
    const old = `${Date.now() - 2 * 3_600_000}-${"a".repeat(16)}`;
    const young = `${Date.now() - 60_000}-${"b".repeat(16)}`;
    const future = `${Date.now() + 2 * 3_600_000}-${"f".repeat(16)}`;
    for (const n of [old, young, future]) g.git("worktree", "add", "--detach", "--quiet", join(dir, n), "HEAD");
    mkdirSync(join(dir, "keep-me"));
    // An old folder that is no worktree, for example after a crash during the checkout.
    const loose = `${Date.now() - 2 * 3_600_000}-${"c".repeat(16)}`;
    mkdirSync(join(dir, loose));
    expect(gate(g.dir, clean, "--base", "main").code).toBe(0);
    expect(snapshots(g.dir).sort()).toEqual([young, future, "keep-me"].sort());
    expect(worktrees(g).some((l) => l.endsWith(old))).toBe(false);
    expect(worktrees(g).some((l) => l.endsWith(young))).toBe(true);
    expect(worktrees(g).some((l) => l.endsWith(future))).toBe(true);
  });
  test("no hook runs on the snapshot's checkout", () => {
    const g = repo();
    const hook = join(g.dir, ".git", "hooks", "post-checkout");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\n: > "${join(g.dir, ".git", "hook-ran")}"\n`);
    chmodSync(hook, 0o755);
    expect(gate(g.dir, clean, "--base", "main").code).toBe(0);
    expect(existsSync(join(g.dir, ".git", "hook-ran"))).toBe(false);
  });
});

describe("round 4: the reader's paths, concurrent gates, and the reader's flags", () => {
  /** A gate whose stub fills `@ROOT@` in the answer with what `root` says, in the snapshot, at call time. */
  const gateRooted = (g: ReturnType<typeof repo>, answer: unknown, rootExpr: string, ...a: string[]) => {
    const template = join(g.dir, ".git", "template.json");
    const reply = join(g.dir, ".git", "reply.json");
    writeFileSync(template, JSON.stringify({ result: JSON.stringify(answer) }));
    return run(["bun", GATE, "--base", "main", ...a], g.dir, "", { STUB_MARK: join(g.dir, ".git", "stub-ran"), STUB_REPO: g.dir, STUB_FILE: reply, STUB_RUN: `/usr/bin/sed "s|@ROOT@|${rootExpr}|g" "${template}" > "${reply}"` });
  };
  const rooted = { findings: [{ ...untrue, path: "@ROOT@/README.md", evidence: [{ ...untrue.evidence[0]!, path: "@ROOT@/src/a.ts" }] }] };
  for (const [name, rootExpr] of [["the snapshot, as given", "$(pwd)"], ["the snapshot, with symlinks resolved", "$(pwd -P)"], ["the repository", "$STUB_REPO"]] as const) {
    test(`absolute paths under ${name} block, and the receipt stores them relative`, () => {
      const g = withCode();
      const r = gateRooted(g, rooted, rootExpr, "--json");
      expect(r.code).toBe(1);
      const out = JSON.parse(r.out);
      expect(out.refused).toEqual([]);
      expect(out.findings).toMatchObject([{ path: "README.md", evidence: [{ path: "src/a.ts" }] }]);
      expect((readReceipt(g.dir)!.answer as { findings: { path: string }[] }).findings[0]!.path).toBe("README.md");
      expect(verify(g.dir).code).toBe(1);
    });
  }
  test("a path that leaves the snapshot stays refused", () => {
    const g = withCode();
    const escape = { findings: [{ ...rooted.findings[0]!, path: "@ROOT@/../README.md" }] };
    const r = gateRooted(g, escape, "$(pwd)", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).refused).toHaveLength(1);
    expect(JSON.parse(r.out).findings).toEqual([]);
  });
  test("a path that leaves the snapshot and lands in the repository maps to the repository's file", () => {
    // The snapshot is <repo>/.git/docledger-snapshots/<name>, so three steps up is the repository.
    const g = withCode();
    const up = { findings: [{ ...rooted.findings[0]!, path: "@ROOT@/../../../README.md" }] };
    const r = gateRooted(g, up, "$(pwd)", "--json");
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).refused).toEqual([]);
    expect(JSON.parse(r.out).findings).toMatchObject([{ path: "README.md" }]);
    expect((readReceipt(g.dir)!.answer as { findings: { path: string }[] }).findings[0]!.path).toBe("README.md");
  });
  test("a root given through a symlink still matches a path in its resolved form", () => {
    // The gate gets both roots from git, which resolves symlinks, so only a direct call reaches this.
    const real = join(root, `real-${n++}`);
    mkdirSync(real);
    const link = `${real}-link`;
    symlinkSync(real, link);
    expect(relativePath(rootForms(link), join(realpathSync(real), "docs", "a.md"))).toBe(join("docs", "a.md"));
  });
  test("the reader is told to give relative paths", () => {
    const g = repo();
    const stdin = join(g.dir, ".git", "stdin");
    gateWith(g.dir, clean, { STUB_STDIN: stdin }, "--base", "main");
    const input = JSON.parse(readFileSync(stdin, "utf8").split("\n").find((l) => l.startsWith('{"repo"'))!);
    expect(input.paths).toContain("relative to repo");
  });
  test("the reader gets exactly the read-only tools and the git dir", () => {
    const g = repo();
    const argv = join(g.dir, ".git", "argv");
    gateWith(g.dir, clean, { STUB_ARGV: argv }, "--base", "main");
    expect(readFileSync(argv, "utf8").trim().split("\n")).toEqual(["-p", "--output-format", "json", "--restricted", "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--allowedTools", "Read,Grep,Glob", "--add-dir", g.git("rev-parse", "--absolute-git-dir")]);
  });
  test("a lock left on another run's index does not stop a writer", () => {
    const g = repo();
    writeFileSync(join(g.dir, ".git", "docledger-index.lock"), "");
    expect(check(g.dir, clean, "--receipt", "--base", "main").code).toBe(0);
    expect(gate(g.dir, clean, "--base", "main").code).toBe(0);
  });
  test("a git error after the call is reported as it is, not as a changed file", () => {
    const g = repo();
    const r = gateWith(g.dir, clean, { STUB_RUN: 'printf broken > "$STUB_REPO/.git/index"' }, "--base", "main");
    expect(r.code).toBe(2);
    expect(r.err).toContain("git ");
    expect(r.err).not.toContain("changed during the review");
    expect(existsSync(receiptPath(g.dir))).toBe(false);
  });
  test("pruning a stale snapshot leaves a user's moved worktree record alone", () => {
    const g = repo();
    const dir = join(g.dir, ".git", "docledger-snapshots");
    const moved = join(root, `moved-${n}`);
    g.git("worktree", "add", "--detach", "--quiet", moved, "HEAD");
    renameSync(moved, `${moved}-elsewhere`);
    const old = `${Date.now() - 2 * 3_600_000}-${"d".repeat(16)}`;
    const gone = `${Date.now() - 2 * 3_600_000}-${"e".repeat(16)}`;
    for (const x of [old, gone]) g.git("worktree", "add", "--detach", "--quiet", join(dir, x), "HEAD");
    rmSync(join(dir, gone), { recursive: true });
    expect(gate(g.dir, clean, "--base", "main").code).toBe(0);
    const listed = g.git("worktree", "list", "--porcelain");
    expect(listed).toContain(moved);
    expect(listed).not.toContain(old);
    expect(listed).not.toContain(gone);
  });
  test("a gate in a linked worktree keeps its snapshot in the common git directory", () => {
    const g = repo();
    const linked = join(root, `linked-${n}`);
    g.git("worktree", "add", "--quiet", "-b", "linked", linked, "feature");
    const cwd = join(root, `linked-${n}-cwd`);
    const r = run(["bun", GATE, "--base", "main"], linked, "", { STUB_MARK: join(root, `linked-${n}-ran`), STUB_RUN: `pwd -P > "${cwd}"`, STUB_OUT: JSON.stringify({ result: JSON.stringify(clean) }) });
    expect(r.code).toBe(0);
    expect(readFileSync(cwd, "utf8").startsWith(realpathSync(join(g.dir, ".git", "docledger-snapshots")) + "/")).toBe(true);
  });
  test("a nested file named like the dismissals file stays in the hash", () => {
    const g = repo();
    review(g.dir, clean);
    g.put("docs/.docledger-dismissed.jsonl", dismissal(filler));
    g.commit("a nested file of that name");
    expect(verify(g.dir).code).toBe(1);
    expect(verify(g.dir).out).toContain("stale");
  });
  test("the patch of a submodule change does not depend on diff.submodule", () => {
    const g = repo();
    const blank = g.git("commit-tree", g.git("mktree"), "-m", "x");
    g.git("update-index", "--add", "--cacheinfo", `160000,${blank},sub`);
    g.git("commit", "-qm", "submodule");
    const patch = changeDiff(g.dir, "main", "HEAD");
    g.git("config", "diff.submodule", "log");
    expect(g.git("diff", "main", "HEAD")).toContain("Submodule sub");
    expect(changeDiff(g.dir, "main", "HEAD")).toBe(patch);
  });
});

describe("round 5: a signal before the call, left index files, and a stale snapshot that git cannot remove", () => {
  const indexFiles = (dir: string) => readdirSync(join(dir, ".git")).filter((x) => x.startsWith("docledger-index-"));
  // A `git` that runs the real one, then, the first time its arguments hold $SLOW_ON, marks $SLOW_MARK,
  // sleeps a second and marks $SLOW_DONE. With $SLOW_FAIL it exits 1 at once after the real git.
  const slowBin = join(root, "slowbin");
  mkdirSync(slowBin);
  writeFileSync(join(slowBin, "git"), '#!/bin/sh\ncase " $* " in *" $SLOW_ON "*) if [ ! -e "$SLOW_MARK" ]; then "$REAL_GIT" "$@"; s=$?; : > "$SLOW_MARK"; [ -n "$SLOW_FAIL" ] && exit 1; /bin/sleep 1; : > "$SLOW_DONE"; exit $s; fi;; esac\nexec "$REAL_GIT" "$@"\n');
  chmodSync(join(slowBin, "git"), 0o755);
  // Its PATH holds the slow git and bun, and no `claude`, not even the stub. A gate that reached the
  // model call would fail to start it and exit 2, not with the signal's code.
  symlinkSync(process.execPath, join(slowBin, "bun"));
  const slowGate = (g: ReturnType<typeof repo>, on: string, env: Record<string, string> = {}) => Bun.spawn(["bun", GATE, "--base", "main"], { cwd: g.dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: slowBin, REAL_GIT: Bun.which("git")!, SLOW_ON: on, SLOW_MARK: `${g.dir}-mark`, SLOW_DONE: `${g.dir}-done`, ...env } });
  const waitFor = async (f: string) => { for (let i = 0; i < 400 && !existsSync(f); i++) await Bun.sleep(25); return existsSync(f); };
  const nothingLeft = (g: ReturnType<typeof repo>) => {
    expect(snapshots(g.dir)).toEqual([]);
    expect(worktrees(g)).toHaveLength(1);
    expect(indexFiles(g.dir)).toEqual([]);
    expect(existsSync(receiptPath(g.dir))).toBe(false);
  };

  test("a signal during the first read-tree or during the snapshot's checkout leaves nothing behind, and no model runs", async () => {
    for (const on of ["read-tree", "worktree add"]) {
      for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
        const g = repo();
        const p = slowGate(g, on);
        expect(await waitFor(`${g.dir}-mark`)).toBe(true);
        p.kill(signal);
        expect(await p.exited).toBe(code);
        // A gate with no handler dies at once, and the slow git goes on after it.
        expect(await waitFor(`${g.dir}-done`)).toBe(true);
        nothingLeft(g);
      }
    }
  });
  test("a checkout that fails after git made the worktree leaves nothing behind", async () => {
    const g = repo();
    const p = slowGate(g, "worktree add", { SLOW_FAIL: "1" });
    expect(await p.exited).toBe(2);
    expect(await new Response(p.stderr).text()).toContain("worktree add");
    expect(existsSync(`${g.dir}-mark`)).toBe(true);
    nothingLeft(g);
  });
  test("an index file older than an hour is pruned; nothing else in the git directory is", () => {
    const g = repo();
    const gd = join(g.dir, ".git");
    const gone = ["docledger-index-1-deadbeef", "docledger-index-1-deadbeef.lock"];
    const young = "docledger-index-2-cafebabe";
    const other = ["docledger-index.lock", "docledger-index-x", "docledger-index-3-0123456789", "docledger-indexes", "notes.txt"];
    for (const x of [...gone, young, ...other]) writeFileSync(join(gd, x), "");
    mkdirSync(join(gd, "docledger-index-4-abcdef01"));
    const hoursAgo = Date.now() / 1000 - 2 * 3600;
    for (const x of [...gone, ...other, "docledger-index-4-abcdef01"]) utimesSync(join(gd, x), hoursAgo, hoursAgo);
    expect(gate(g.dir, clean, "--base", "main").code).toBe(0);
    for (const x of gone) expect(existsSync(join(gd, x))).toBe(false);
    for (const x of [young, ...other, "docledger-index-4-abcdef01"]) expect(existsSync(join(gd, x))).toBe(true);
  });
  test("a stale snapshot with no .git, a locked one, and one replaced by a symlink go, with their records; the symlink's target and a user's worktree stay", () => {
    const g = repo();
    const dir = join(g.dir, ".git", "docledger-snapshots");
    const name = (c: string) => `${Date.now() - 2 * 3_600_000}-${c.repeat(16)}`;
    const [bare, locked, linked] = [name("1"), name("2"), name("3")];
    for (const x of [bare, locked, linked]) g.git("worktree", "add", "--detach", "--quiet", join(dir, x), "HEAD");
    rmSync(join(dir, bare, ".git"));
    g.git("worktree", "lock", join(dir, locked));
    // The link points to the snapshot's own folder, moved away. git would follow it and empty that folder.
    const target = join(root, `target-${n}`);
    renameSync(join(dir, linked), target);
    symlinkSync(target, join(dir, linked));
    const user = `user-${n}`;
    g.git("worktree", "add", "--detach", "--quiet", join(root, user), "HEAD");
    for (let run = 0; run < 2; run++) {
      const r = gate(g.dir, clean, "--base", "main");
      expect(r.code).toBe(0);
      expect(r.err).not.toContain("could not remove the snapshot");
    }
    expect(snapshots(g.dir)).toEqual([]);
    const listed = g.git("worktree", "list", "--porcelain");
    for (const x of [bare, locked, linked]) expect(listed).not.toContain(x);
    expect(listed).toContain(user);
    expect(readdirSync(join(g.dir, ".git", "worktrees"))).toHaveLength(1);
    expect(readFileSync(join(target, "README.md"), "utf8")).toContain(filler.quote);
    expect(existsSync(join(target, ".git"))).toBe(true);
  });
  test("the fallback removes nothing outside the snapshots folder, and nothing there without a snapshot's name", () => {
    const g = repo();
    // Named as a snapshot, but outside the snapshots folder.
    const outside = join(root, `${Date.now() - 2 * 3_600_000}-${"9".repeat(16)}`);
    const misnamed = join(g.dir, ".git", "docledger-snapshots", "keep-me");
    for (const x of [outside, misnamed]) { g.git("worktree", "add", "--detach", "--quiet", x, "HEAD"); g.git("worktree", "lock", x); }
    for (const x of [outside, misnamed]) {
      const r = run(["bun", "-e", `import { removeSnapshot } from ${JSON.stringify(CHECK)}; removeSnapshot(process.env.R!, process.env.P!);`], root, "", { R: g.git("rev-parse", "--show-toplevel"), P: realpathSync(x) });
      expect(r.err).toContain("could not remove the snapshot");
      expect(existsSync(join(x, "README.md"))).toBe(true);
    }
    expect(worktrees(g)).toHaveLength(3);
  });
  test("after the call, an edit behind a skip-worktree mark is reported as such, and a plain edit as a changed file", () => {
    // The mark set during the call, and set before it on a clean file. In both, the edit is behind the mark.
    const during = gateWith(repo().dir, clean, { STUB_RUN: 'git -C "$STUB_REPO" update-index --skip-worktree README.md && printf x > "$STUB_REPO/README.md"' }, "--base", "main");
    const before = repo();
    before.git("update-index", "--skip-worktree", "README.md");
    const marked = gateWith(before.dir, clean, { STUB_RUN: 'printf x > "$STUB_REPO/README.md"' }, "--base", "main");
    for (const hidden of [during, marked]) {
      expect(hidden.code).toBe(2);
      expect(hidden.err).toContain("after the review, a file outside the sparse checkout, or marked skip-worktree, differs from HEAD");
      expect(hidden.err).not.toContain("a tracked file changed");
    }
    const edited = gateWith(repo().dir, clean, { STUB_RUN: 'printf x > "$STUB_REPO/README.md"' }, "--base", "main");
    expect(edited.code).toBe(2);
    expect(edited.err).toContain("a tracked file changed during the review");
  });
});
