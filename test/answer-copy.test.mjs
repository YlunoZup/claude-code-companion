// Tests for src/answer-copy.py, the relay that answers Claude Code's two
// questions when /swap moves a conversation to another Claude account.
//
// A fake Claude Code stands in for the real one: it draws the questions the
// way Claude Code does, ignores keys for a moment as Claude Code does while a
// question settles, moves its highlight on Down, and records what Enter chose.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IS_WINDOWS, REPO_ROOT } from "./helpers.test.mjs";

const RELAY = join(REPO_ROOT, "src", "answer-copy.py");
const PYTHON = IS_WINDOWS ? null : ["python3", "/usr/bin/python3"].find((p) => spawnSync(p, ["-c", "1"]).status === 0);
const skip = IS_WINDOWS ? "the relay is POSIX only" : !PYTHON ? "python3 is not installed" : false;

// The fake. FAKE_MODE: copy (the two questions), stuck (a question whose
// highlight never moves), none (no question: echoes a line, exits 7).
const FAKE = String.raw`
import { appendFileSync } from "node:fs";
const log = (line) => appendFileSync(process.env.FAKE_LOG, line + "\n");
const out = (s) => process.stdout.write(s);
const mode = process.env.FAKE_MODE;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.on("SIGTERM", () => { log("sigterm"); process.exit(143); });
// Keys sent before this are lost on a slow machine, so the tests wait for it.
out("FAKE-LISTENING\r\n");

if (mode === "none") {
  let got = "";
  process.stdin.on("data", (d) => {
    got += d.toString();
    if (got.includes("\r")) { out("got " + got.trim() + "\r\n"); log("line " + got.trim()); setTimeout(() => process.exit(7), 50); }
  });
} else {
  // History first: lines that begin like the options, which must not count.
  out("\u276F Copy the file please\r\n\u276F Continue the work\r\n\u276F Exit Claude Code later\r\n");
  const owner = ["Exit Claude Code", "Change login", "Copy to me@example.com and continue"];
  const confirm = ["Continue", "Go Back"];
  let question = null, index = 0, listening = false, enters = 0;
  const draw = () => {
    const options = question === "owner" ? owner : confirm;
    // Redraw in place, the way an Ink dialog does: up to the first option,
    // then each row with the pointer on the highlighted one.
    out("\x1b[" + options.length + "A");
    options.forEach((o, i) => out("\r\x1b[2K" + (i === index ? "\u276F " : "  ") + o + "\r\n"));
  };
  const show = (which) => {
    question = which; listening = false;
    index = which === "confirm" ? Number(process.env.FAKE_CONFIRM_START || 0) : 0;
    if (which === "owner") out("\x1b[2K This session belongs to another account\r\n Started as another account\r\n");
    // FAKE_GARBLE: drawn the way a partial redraw leaves it, letters missing.
    else if (process.env.FAKE_GARBLE) out("\x1b[2K Copythi session tome@example.com? Continuing this conversatio inanewaccount sharesits history.\r\n");
    else out("\x1b[2K Copy this session to me@example.com? Continuing this conversation in a new account shares its history.\r\n");
    const options = which === "owner" ? owner : confirm;
    options.forEach((o, i) => out((i === index ? "\u276F " : "  ") + o + "\r\n"));
    out("enter to confirm \u00B7 esc to exit\r\n");
    // Keys are dropped until the question listens.
    setTimeout(() => { listening = true; }, Number(process.env.FAKE_DEAF_MS || 700));
  };
  if (mode === "trust-first") {
    // The folder-trust question first, which the person answers, slowly.
    out("\x1b[2K Trust this folder?\r\n\u276F No, exit\r\n  Yes, I trust this folder\r\nenter to confirm \u00B7 esc to cancel\r\n");
    question = "trust";
  } else setTimeout(() => show("owner"), 300);
  process.stdin.on("data", (d) => {
    const keys = d.toString();
    if (question === "trust") {
      if (keys === "y") { log("trusted"); show("owner"); } else log("trust ignored " + JSON.stringify(keys));
      return;
    }
    if (!listening) { log("dropped " + JSON.stringify(keys)); return; }
    if (keys === "x") { log("typed x"); return; }
    if (keys === "\x1b[B" && mode !== "stuck") {
      index = (index + 1) % (question === "owner" ? owner : confirm).length;
      out("\x1b[1A"); draw(); out("\x1b[1B");
      return;
    }
    if (keys === "\r") {
      enters++;
      const picked = (question === "owner" ? owner : confirm)[index];
      log(question + ": " + picked);
      if (question === "owner" && index === 0) process.exit(3);
      if (question === "owner" && index === 1) process.exit(4);
      if (question === "owner") return show("confirm");
      if (index === 1) return show("owner");
      out("Copied to me@example.com. The original stays with the account that started it.\r\n\u23F5\u23F5 bypass permissions on\r\n");
      setTimeout(() => process.exit(0), 300);
    }
  });
  setTimeout(() => { log("timeout enters=" + enters); process.exit(5); }, Number(process.env.FAKE_LIFETIME_MS || 6000));
}
`;

function run({ mode, input = [], env = {}, killAfterMs = null }) {
  const dir = mkdtempSync(join(tmpdir(), "ccc-answer-"));
  const fake = join(dir, "fake.mjs");
  const log = join(dir, "log.txt");
  writeFileSync(fake, FAKE);
  writeFileSync(log, "");
  return new Promise((resolve) => {
    const child = spawn(PYTHON, [RELAY, "--", process.execPath, fake], {
      env: { ...process.env, FAKE_MODE: mode, FAKE_LOG: log, CCC_ANSWER_STEP_MS: "250", CCC_ANSWER_WATCH_MS: "4000", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    // Each input goes after `afterText` has been drawn (the fake listening, by
    // default), and `atMs` after that: not after a fixed time from the start,
    // which a slow machine outruns.
    const pending = input.map((item) => ({ afterText: "FAKE-LISTENING", ...item, sent: false }));
    const feed = () => {
      for (const item of pending) {
        if (!item.sent && stdout.includes(item.afterText)) {
          item.sent = true;
          setTimeout(() => child.stdin.write(item.data), item.atMs || 0);
        }
      }
    };
    child.stdout.on("data", feed);
    // The signal too waits for the fake to be listening, so its handler is in place.
    let killing = false;
    if (killAfterMs) {
      child.stdout.on("data", () => {
        if (!killing && stdout.includes("FAKE-LISTENING")) {
          killing = true;
          setTimeout(() => child.kill("SIGTERM"), killAfterMs);
        }
      });
    }
    const guard = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("exit", (code, signal) => {
      clearTimeout(guard);
      const lines = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
      rmSync(dir, { recursive: true, force: true });
      resolve({ code, signal, stdout, lines });
    });
  });
}

describe("answer-copy.py", { skip }, () => {
  test("answers both questions: Copy, then Continue, and never lands on anything else", async () => {
    const r = await run({ mode: "copy" });
    assert.equal(r.code, 0, r.lines.join("\n"));
    const answers = r.lines.filter((l) => /^(owner|confirm): /.test(l));
    assert.deepEqual(answers, ["owner: Copy to me@example.com and continue", "confirm: Continue"]);
    assert.match(r.stdout, /Copied to me@example\.com/, "Claude Code's screen reaches the terminal");
  });

  test("a second question that starts on Go Back, drawn in pieces, still ends on Continue", async () => {
    const r = await run({ mode: "copy", env: { FAKE_CONFIRM_START: "1", FAKE_GARBLE: "1", FAKE_DEAF_MS: "1200" } });
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.deepEqual(r.lines.filter((l) => /^(owner|confirm): /.test(l)), ["owner: Copy to me@example.com and continue", "confirm: Continue"]);
  });

  test("keys sent before the question listens are dropped, and made again", async () => {
    const r = await run({ mode: "copy", env: { FAKE_DEAF_MS: "1600" } });
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.ok(r.lines.some((l) => l.startsWith("dropped")), "the test should have had keys dropped");
    assert.deepEqual(r.lines.filter((l) => /^(owner|confirm): /.test(l)), ["owner: Copy to me@example.com and continue", "confirm: Continue"]);
  });

  test("a question whose highlight never moves is left alone: no Enter at all", async () => {
    const r = await run({ mode: "stuck", env: { FAKE_LIFETIME_MS: "5000" } });
    assert.equal(r.code, 5, r.lines.join("\n"));
    assert.ok(r.lines.includes("timeout enters=0"), r.lines.join("\n"));
  });

  test("a key the person presses hands the question back", async () => {
    // While it is still on its way to Copy: listening from 500 ms, Copy reached at
    // about 800 ms, Enter no sooner than 600 ms after that.
    const r = await run({ mode: "copy", input: [{ afterText: "belongs to another account", atMs: 600, data: "x" }], env: { FAKE_DEAF_MS: "200", FAKE_LIFETIME_MS: "4000" } });
    assert.equal(r.code, 5, r.lines.join("\n"));
    assert.ok(r.lines.includes("typed x"));
    assert.ok(r.lines.includes("timeout enters=0"), r.lines.join("\n"));
  });

  test("the terminal's own replies, such as focus changes, do not count as the person", async () => {
    const r = await run({ mode: "copy", input: [{ afterText: "belongs to another account", atMs: 150, data: "\x1b[I" }, { afterText: "belongs to another account", atMs: 200, data: "\x1b[?62;c" }] });
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.deepEqual(r.lines.filter((l) => /^(owner|confirm): /.test(l)), ["owner: Copy to me@example.com and continue", "confirm: Continue"]);
  });

  test("a question of another kind first, such as trusting the folder, is left to the person, and the copy questions after it still answered", async () => {
    // The watch for the first question is shorter than the person takes over
    // the trust question, so only seeing it on screen keeps the watch going.
    const r = await run({ mode: "trust-first", input: [{ afterText: "Trust this folder", atMs: 1500, data: "y" }], env: { CCC_ANSWER_WATCH_MS: "700", FAKE_LIFETIME_MS: "8000" } });
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.ok(!r.lines.some((l) => l.startsWith("trust ignored")), "nothing was pressed at the trust question");
    assert.deepEqual(r.lines.filter((l) => /^(owner|confirm): /.test(l)), ["owner: Copy to me@example.com and continue", "confirm: Continue"]);
  });

  test("without a question, everything passes straight through, exit status included", async () => {
    const r = await run({ mode: "none", input: [{ data: "hello\r" }] });
    assert.equal(r.code, 7);
    assert.match(r.stdout, /got hello/);
  });

  test("SIGTERM, as /swap sends it, reaches Claude Code, and its status comes back", async () => {
    const r = await run({ mode: "none", killAfterMs: 200 });
    assert.equal(r.code, 143);
    assert.ok(r.lines.includes("sigterm"));
  });
});
