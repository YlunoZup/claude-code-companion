// Integration tests for the bash launcher.
//
// A stub `claude` on PATH records CLAUDE_CONFIG_DIR and its arguments instead of
// launching anything, so these assert the one thing the launcher exists to do:
// hand the right profile directory to the right process.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { gitBashCannotUse, IS_WINDOWS, makeSandbox, usageAnswer } from "./helpers.test.mjs";

// Every launch carries /swap's hook in a --settings file of its own, put in
// front of the arguments; the tests under "/swap" check it. Everywhere else it
// is set aside, so those tests go on asserting exactly what reaches claude.
const SWAP_SETTINGS = /^--settings (\S*ccc-swap\.[^/\s]+\/settings\.json)(?: --plugin-dir \S+[\\/](?:swap-mod|ccc-swap))?(?: |$)/;

/** Parse the last recorded stub invocation. */
function lastCall(sb) {
  const calls = sb.calls().filter((l) => l.startsWith("claude "));
  assert.ok(calls.length > 0, "claude was never launched");
  return parseCall(calls[calls.length - 1]);
}

function parseCall(line) {
  const m = /^claude cfg=\[(.*)\] args=\[(.*)\]$/.exec(line);
  assert.ok(m, `unparsable call line: ${line}`);
  const swap = SWAP_SETTINGS.exec(m[2]);
  return { configDir: m[1], args: swap ? m[2].slice(swap[0].length) : m[2] };
}

/** The --settings file a recorded launch was given for /swap, or null. */
function swapSettingsOf(line) {
  const m = /^claude cfg=\[.*\] args=\[(.*)\]$/.exec(line);
  const swap = m && SWAP_SETTINGS.exec(m[1]);
  return swap ? swap[1] : null;
}

describe("ccc <number>", () => {
  let sb;
  before(() => {
    sb = makeSandbox();
    const r = sb.install();
    assert.equal(r.status, 0, r.stderr);
  });
  after(() => sb.cleanup());

  test("slot 1 launches the default profile with no CLAUDE_CONFIG_DIR", () => {
    const r = sb.ccc(["1"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lastCall(sb).configDir, "<unset>");
    assert.equal(lastCall(sb).args, "--dangerously-skip-permissions");
  });

  test("slot 2 points at the account2 profile", () => {
    const r = sb.ccc(["2"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account2"));
  });

  test("a slot configured in config.json but never installed still resolves", () => {
    sb.ccc(["3"]);
    assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account3"));
  });

  test("an unconfigured slot falls back to the accountN convention", () => {
    sb.ccc(["9"]);
    assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account9"));
  });

  test("a leading dash is accepted, as it always has been", () => {
    sb.ccc(["-2"]);
    assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account2"));
  });

  test("everything after the slot reaches claude untouched", () => {
    sb.ccc(["2", "-c", "--dangerously-skip-permissions"]);
    assert.equal(lastCall(sb).args, "-c --dangerously-skip-permissions");
  });

  // The Windows launcher used to forward only %1..%9.
  test("more than nine arguments are all forwarded", () => {
    const args = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"].map((n) => `--a${n}`);
    sb.ccc(["2", ...args]);
    assert.equal(lastCall(sb).args, `--dangerously-skip-permissions ${args.join(" ")}`);
  });

  test("ccc -1 starts the default account with permissions bypassed", () => {
    const r = sb.ccc(["-1"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(lastCall(sb), { configDir: "<unset>", args: "--dangerously-skip-permissions" });
  });

  for (const [name, args, expected] of [
    ["an explicit planning mode", ["--permission-mode", "plan", "-c"], "--permission-mode plan -c"],
    ["an explicit manual mode", ["--permission-mode", "manual"], "--permission-mode manual"],
    ["an equals-style permission mode", ["--permission-mode=plan"], "--permission-mode=plan"],
    ["a permission-looking positional argument", ["--", "--permission-mode"], "--dangerously-skip-permissions -- --permission-mode"],
    ["permission-option text in a prompt", ["--append-system-prompt", "Document --permission-mode without changing modes."], "--dangerously-skip-permissions --append-system-prompt Document --permission-mode without changing modes."],
    ["quoted prompt text", ["--append-system-prompt", 'Keep "quotes", spaces, & separators as text.'], '--dangerously-skip-permissions --append-system-prompt Keep "quotes", spaces, & separators as text.'],
  ]) {
    test(`preserves ${name}`, () => {
      const r = sb.ccc(["2", ...args]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(lastCall(sb).args, expected);
    });
  }

  test("launching a profile wires up the shared session history", () => {
    sb.ccc(["5"]);
    const link = join(sb.profilesDir, "account5", "projects");
    assert.ok(existsSync(link), "projects link should exist");
    writeFileSync(join(sb.claudeDir, "projects", "from-default.txt"), "shared");
    assert.ok(
      existsSync(join(link, "from-default.txt")),
      "the profile should see the default profile's sessions"
    );
  });
});

describe("ccc <number> honours config.json over convention", () => {
  test("slot 1 mapped to a real directory launches that directory", () => {
    const sb = makeSandbox();
    try {
      assert.equal(sb.install().status, 0);
      sb.writeJson(sb.configPath, {
        accounts: { 1: { name: "Work first", configDir: "work" } },
      });

      sb.ccc(["1"]);
      assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "work"));
    } finally {
      sb.cleanup();
    }
  });

  test("an entry with configDir null is the default profile whatever its slot", () => {
    const sb = makeSandbox();
    try {
      assert.equal(sb.install().status, 0);
      sb.writeJson(sb.configPath, { accounts: { 4: { name: "Personal", configDir: null } } });

      sb.ccc(["4"]);
      assert.equal(lastCall(sb).configDir, "<unset>");
    } finally {
      sb.cleanup();
    }
  });
});

describe("ccc add", () => {
  test("allocates the next slot and leaves the existing ones alone", () => {
    const sb = makeSandbox();
    try {
      assert.equal(sb.install().status, 0);

      const r = sb.ccc(["add", "Client", "Project"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Account 4 added/);

      const config = sb.readJson(sb.configPath);
      assert.equal(config.accounts["4"].name, "Client Project", "the whole name must survive");
      assert.equal(config.accounts["4"].configDir, "account4");
      assert.equal(config.accounts["1"].configDir, null);
      assert.equal(config.accounts["2"].configDir, "account2");
      assert.equal(config.accounts["3"].configDir, "account3");

      assert.match(
        sb.readJson(join(sb.profilesDir, "account4", "settings.json")).statusLine.command,
        /statusline\.js/
      );
    } finally {
      sb.cleanup();
    }
  });

  test("the new slot is immediately launchable", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc(["add", "Fresh"]);
      sb.ccc(["4"]);
      assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account4"));
    } finally {
      sb.cleanup();
    }
  });

  test("prompts for a name when none is given", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["add"], { input: "Typed Name\n" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(sb.readJson(sb.configPath).accounts["4"].name, "Typed Name");
    } finally {
      sb.cleanup();
    }
  });

  test("an empty answer falls back to the default name", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc(["add"], { input: "\n" });
      assert.equal(sb.readJson(sb.configPath).accounts["4"].name, "Account 4");
    } finally {
      sb.cleanup();
    }
  });

  // A single syntax error in config.json used to reset it to one account and
  // re-point slot 1 at a brand-new profile.
  test("refuses to touch a config.json it cannot parse", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const original = '{"accounts":{"1":{"name":"One","configDir":null},"2":{}},}';
      writeFileSync(sb.configPath, original);

      const r = sb.ccc(["add", "Nope"]);

      assert.notEqual(r.status, 0, "should have refused");
      assert.equal(readFileSync(sb.configPath, "utf8"), original, "config must be byte-identical");
      assert.equal(existsSync(join(sb.profilesDir, "account1")), false);
    } finally {
      sb.cleanup();
    }
  });

  test("merges into a settings.json that is already in the target directory", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.writeJson(join(sb.profilesDir, "account4", "settings.json"), {
        theme: "dark",
        permissions: { allow: ["Read"] },
      });

      sb.ccc(["add", "Reused"]);

      const settings = sb.readJson(join(sb.profilesDir, "account4", "settings.json"));
      assert.equal(settings.theme, "dark", "existing settings must survive");
      assert.deepEqual(settings.permissions, { allow: ["Read"] });
      assert.match(settings.statusLine.command, /statusline\.js/);
    } finally {
      sb.cleanup();
    }
  });

  test("a name containing quotes is stored verbatim", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc(["add", `Bob's "Work" Account`]);
      assert.equal(sb.readJson(sb.configPath).accounts["4"].name, `Bob's "Work" Account`);
    } finally {
      sb.cleanup();
    }
  });
});

describe("home directories that need quoting", () => {
  for (const homeName of ["home with spaces", "o'brien"]) {
    const skip = gitBashCannotUse(homeName);

    test(`ccc add works when HOME is ${JSON.stringify(homeName)}`, { skip }, () => {
      const sb = makeSandbox({ homeName });
      try {
        assert.equal(sb.install().status, 0);

        const r = sb.ccc(["add", "Quoted"]);
        assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
        assert.equal(sb.readJson(sb.configPath).accounts["4"].name, "Quoted");
      } finally {
        sb.cleanup();
      }
    });

    test(`ccc <n> works when HOME is ${JSON.stringify(homeName)}`, { skip }, () => {
      const sb = makeSandbox({ homeName });
      try {
        sb.install();
        sb.ccc(["2"]);
        assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account2"));
      } finally {
        sb.cleanup();
      }
    });
  }
});

describe("the picker path", () => {
  test("a chosen profile is passed to claude", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["--resume"], { input: "2\n" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account2"));
      assert.equal(lastCall(sb).args, "--dangerously-skip-permissions --resume");
    } finally {
      sb.cleanup();
    }
  });

  test("an explicit permission mode survives the picker", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["--permission-mode", "plan"], { input: "2\n" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(lastCall(sb).args, "--permission-mode plan");
    } finally { sb.cleanup(); }
  });

  test("choosing the default profile leaves CLAUDE_CONFIG_DIR unset", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc([], { input: "1\n" });
      assert.equal(lastCall(sb).configDir, "<unset>");
    } finally {
      sb.cleanup();
    }
  });

  test("quitting launches nothing at all", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc([], { input: "q\n" });
      assert.equal(r.status, 0);
      assert.deepEqual(sb.calls(), [], "claude must not have been launched");
    } finally {
      sb.cleanup();
    }
  });
});

describe("missing dependencies", () => {
  // These paths used to leak a raw stack trace and still exit 0, so the caller
  // saw success while claude never ran.
  test("no node on PATH fails loudly instead of silently", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["2"], { env: sb.envWithoutNode() });

      assert.notEqual(r.status, 0, "must not report success");
      assert.match(r.stderr, /Node\.js is required/);
      assert.deepEqual(sb.calls(), []);
    } finally {
      sb.cleanup();
    }
  });

  test("a missing profiles.cjs points at the installer", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      rmSync(join(sb.profilesDir, "profiles.cjs"));

      const r = sb.ccc(["2"]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Re-run the installer/);
    } finally {
      sb.cleanup();
    }
  });

  test("a missing picker.mjs points at the installer", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      rmSync(join(sb.profilesDir, "picker.mjs"));

      const r = sb.ccc([]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Re-run the installer/);
    } finally {
      sb.cleanup();
    }
  });

  test("a missing claude is reported before anything else happens", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      // The shell stub, and on Windows the .cmd one beside it.
      for (const stub of ["claude", "claude.cmd"]) rmSync(join(sb.stubs, stub), { force: true });

      const r = sb.ccc(["2"]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /claude was not found/);
    } finally {
      sb.cleanup();
    }
  });
});

describe("the statusline is wired on every launch", () => {
  const settingsOf = (sb, dir) => join(dir || sb.claudeDir, "settings.json");

  // A profile created by logging in, rather than by `ccc add`, used to get no
  // statusline at all.
  test("a profile launched for the first time gets one", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc(["7"]);
      const settings = sb.readJson(settingsOf(sb, join(sb.profilesDir, "account7")));
      assert.match(settings.statusLine.command, /statusline\.js/);
    } finally {
      sb.cleanup();
    }
  });

  test("a statusLine that went missing is put back, through the picker too", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const file = settingsOf(sb, join(sb.profilesDir, "account2"));
      sb.writeJson(file, { theme: "dark" });

      sb.ccc([], { input: "2\n" });

      const settings = sb.readJson(file);
      assert.equal(settings.theme, "dark");
      assert.match(settings.statusLine.command, /statusline\.js/);
    } finally {
      sb.cleanup();
    }
  });

  test("the default profile is covered as well", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.writeJson(settingsOf(sb), { model: "opus" });

      sb.ccc(["1"]);

      assert.match(sb.readJson(settingsOf(sb)).statusLine.command, /statusline\.js/);
    } finally {
      sb.cleanup();
    }
  });

  test("somebody else's statusline is left exactly as it is", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const file = settingsOf(sb, join(sb.profilesDir, "account2"));
      sb.writeJson(file, { statusLine: { type: "command", command: "npx -y ccstatusline@latest" } });
      const before = readFileSync(file, "utf8");

      sb.ccc(["2"]);

      assert.equal(readFileSync(file, "utf8"), before);
    } finally {
      sb.cleanup();
    }
  });

  test("a settings.json that does not parse is never rewritten", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const file = settingsOf(sb, join(sb.profilesDir, "account2"));
      const original = '{ "theme": "dark", }';
      writeFileSync(file, original);

      const r = sb.ccc(["2"]);

      assert.equal(r.status, 0, "a bad settings.json must not stop the launch");
      assert.equal(readFileSync(file, "utf8"), original);
      assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account2"));
    } finally {
      sb.cleanup();
    }
  });
});

describe("shared session history", () => {
  test("an existing real projects directory in a profile is never replaced", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const projects = join(sb.profilesDir, "account6", "projects");
      mkdirSync(projects, { recursive: true });
      writeFileSync(join(projects, "keep.txt"), "real history");

      sb.ccc(["6"]);

      assert.equal(readFileSync(join(projects, "keep.txt"), "utf8"), "real history");
    } finally {
      sb.cleanup();
    }
  });
});

describe("ccc help", () => {
  for (const flag of ["help", "-h", "--help"]) {
    test(`ccc ${flag} lists every command and launches nothing`, () => {
      const sb = makeSandbox();
      try {
        sb.install();
        const r = sb.ccc([flag]);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /^ccc — Claude Code Companion/);
        assert.match(r.stdout, /ccc login <n>/);
        assert.match(r.stdout, /ccc repair \[n\]/);
        assert.deepEqual(sb.calls(), []);
      } finally {
        sb.cleanup();
      }
    });
  }
});

describe("ccc list", () => {
  test("prints every account with its live usage, and launches nothing", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.signIn("account2", { email: "work@example.com" });
      sb.setUsage({ account2: usageAnswer({ fiveHour: 25, weekly: 60 }) });

      const r = sb.ccc(["list"]);

      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /work@example\.com/);
      assert.match(r.stdout, /75% left/);
      assert.match(r.stdout, /40% left/);
      assert.deepEqual(sb.calls().filter((l) => l.startsWith("claude ")), [], "no session may start");
    } finally {
      sb.cleanup();
    }
  });
});

describe("ccc login and logout", () => {
  test("ccc login <n> runs Claude Code's own sign-in in that profile", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["login", "2"]);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(lastCall(sb), { configDir: join(sb.profilesDir, "account2"), args: "auth login" });
    } finally {
      sb.cleanup();
    }
  });

  test("slot 1 signs in the default profile, with CLAUDE_CONFIG_DIR unset", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc(["login", "1"]);
      assert.deepEqual(lastCall(sb), { configDir: "<unset>", args: "auth login" });
    } finally {
      sb.cleanup();
    }
  });

  test("relogin is login, and passes what follows to claude auth login", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc(["relogin", "3", "--email", "client@example.com"]);
      assert.deepEqual(lastCall(sb), {
        configDir: join(sb.profilesDir, "account3"),
        args: "auth login --email client@example.com",
      });
    } finally {
      sb.cleanup();
    }
  });

  test("ccc logout <n> signs that profile out", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc(["logout", "2"]);
      assert.deepEqual(lastCall(sb), { configDir: join(sb.profilesDir, "account2"), args: "auth logout" });
    } finally {
      sb.cleanup();
    }
  });

  // A brand-new slot is signed in like any other launch: wired up first.
  test("signing in a new slot sets its profile up first", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.ccc(["login", "6"]);
      const dir = join(sb.profilesDir, "account6");
      assert.ok(existsSync(join(dir, "projects")), "shared history should be linked");
      assert.match(sb.readJson(join(dir, "settings.json")).statusLine.command, /statusline\.js/);
    } finally {
      sb.cleanup();
    }
  });

  for (const command of ["login", "logout"]) {
    test(`ccc ${command} without a number says how to use it and starts nothing`, () => {
      const sb = makeSandbox();
      try {
        sb.install();
        const r = sb.ccc([command, "work"]);
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, new RegExp(`Usage: ccc ${command} <number>`));
        assert.deepEqual(sb.calls(), []);
      } finally {
        sb.cleanup();
      }
    });
  }
});

describe("ccc rename and remove", () => {
  test("rename changes the name and nothing else", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["rename", "2", "Client", "Work"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Account 2 is now "Client Work"/);
      assert.deepEqual(sb.readJson(sb.configPath).accounts["2"], { name: "Client Work", configDir: "account2" });
    } finally {
      sb.cleanup();
    }
  });

  test("renaming an account that does not exist fails and writes nothing", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const before = readFileSync(sb.configPath, "utf8");
      const r = sb.ccc(["rename", "9", "Nope"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /There is no account 9/);
      assert.equal(readFileSync(sb.configPath, "utf8"), before);
    } finally {
      sb.cleanup();
    }
  });

  test("rename without a new name says how to use it", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["rename", "2"]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /Usage: ccc rename <number> <new name>/);
    } finally {
      sb.cleanup();
    }
  });

  test("remove takes the account off the list and keeps its folder", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["remove", "2"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Removed account 2/);
      assert.equal(sb.readJson(sb.configPath).accounts["2"], undefined);
      assert.ok(existsSync(join(sb.profilesDir, "account2")), "the folder must be kept");
    } finally {
      sb.cleanup();
    }
  });
});

describe("ccc repair", () => {
  test("checks every account and fixes what it can", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      sb.writeJson(join(sb.profilesDir, "account2", "settings.json"), { theme: "dark" });

      const r = sb.ccc(["repair"]);

      assert.match(r.stdout, /\[1\][\s\S]*\[2\][\s\S]*\[3\]/);
      assert.match(r.stdout, /\+ added the statusline/);
      assert.match(sb.readJson(join(sb.profilesDir, "account2", "settings.json")).statusLine.command, /statusline\.js/);
      assert.equal(r.status, 1, "nobody is signed in, so something still needs the user");
      assert.deepEqual(sb.calls(), [], "repair must not start a session");
    } finally {
      sb.cleanup();
    }
  });

  test("ccc repair <n> checks only that account", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["repair", "3"]);
      assert.match(r.stdout, /\[3\]/);
      assert.doesNotMatch(r.stdout, /\[1\]|\[2\]/);
    } finally {
      sb.cleanup();
    }
  });

  test("an account number that does not exist is refused", () => {
    const sb = makeSandbox();
    try {
      sb.install();
      const r = sb.ccc(["repair", "8"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /There is no account 8/);
    } finally {
      sb.cleanup();
    }
  });
});

// ── The GPT models ───────────────────────────────────────────

describe("independent GPT slots in the Bash launcher", () => {
  let sb;
  before(() => {
    sb = makeSandbox();
    assert.equal(sb.install().status, 0);
    const config = sb.readJson(sb.configPath);
    config.accounts["6"] = { name: "Primary GPT", configDir: "account6", provider: "chatgpt" };
    config.accounts["7"] = { name: "Separate GPT", configDir: "account7", provider: "chatgpt", chatgptProfile: "7" };
    sb.writeJson(sb.configPath, config);
  });
  after(() => sb.cleanup());

  test("numbered auth commands forward the selected slot", () => {
    const file = join(sb.profilesDir, "chatgpt.cjs");
    const original = readFileSync(file, "utf8");
    try {
      writeFileSync(file, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
      for (const [args, expected] of [
        [["login", "7", "--new"], ["login", "7", "--new"]],
        [["logout", "7"], ["logout", "7"]],
        [["gpt", "login", "7", "--no-browser"], ["login", "7", "--no-browser"]],
      ]) {
        const r = sb.ccc(args);
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(JSON.parse(r.stdout), expected);
      }
    } finally {
      writeFileSync(file, original);
    }
  });

  test("slot 7 refuses primary auth and launches only with its own catalog and identity", () => {
    const root = join(sb.profilesDir, "chatgpt");
    const seed = (dir, id, email) => {
      sb.writeJson(join(dir, "auth.json"), {
        client_id: "oaiapp_fixture", account: { email }, access_token: "fake-access",
        refresh_token: "fake-refresh", plan_usage: true, expires_at: Date.now() + 3600000,
      });
      sb.writeJson(join(dir, "models.json"), { fetchedAt: Date.now(), models: [{ id, name: id, efforts: [] }] });
    };
    seed(root, "gpt-six", "six@example.com");
    const primary = readFileSync(join(root, "auth.json"), "utf8");
    let r = sb.ccc(["7"]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /ccc gpt login 7/);
    assert.equal(sb.calls().length, 0);

    const probe = join(sb.root, "capture-gpt.cjs");
    const capture = join(sb.root, "gpt-launch.json");
    writeFileSync(probe, `const fs = require("node:fs");
const args = process.argv.slice(2);
const settings = JSON.parse(fs.readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
fs.writeFileSync(process.env.CCC_TEST_CAPTURE_FILE, JSON.stringify({ profile: process.env.CCC_GPT_PROFILE, models: settings.modelPicker.options.map(o => o.model) }));
`);
    sb.env.CCC_TEST_CAPTURE_SCRIPT = probe;
    sb.env.CCC_TEST_CAPTURE_FILE = capture;
    writeFileSync(join(sb.stubs, "claude"), '#!/bin/sh\nexec node "$CCC_TEST_CAPTURE_SCRIPT" "$@"\n', { mode: 0o755 });
    if (IS_WINDOWS) writeFileSync(join(sb.stubs, "claude.cmd"), '@echo off\r\nnode "%CCC_TEST_CAPTURE_SCRIPT%" %*\r\nexit /b %ERRORLEVEL%\r\n');
    seed(join(root, "accounts", "7"), "gpt-seven", "seven@example.com");
    r = sb.ccc(["7", "--permission-mode", "plan"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(capture, "utf8")), { profile: "7", models: ["gpt-seven"] });
    assert.equal(readFileSync(join(root, "auth.json"), "utf8"), primary);
  });
});

describe("ccc and the GPT models", () => {
  let sb;
  const chatgptDir = () => join(sb.profilesDir, "chatgpt");
  // cmd.exe hands a .cmd stub its arguments still quoted.
  // The /swap mod rides along through the router as well; set aside like the
  // rest of /swap's plumbing, so these assert the routing alone.
  const plain = (args) => args.replace(/"/g, "").replace(/ --plugin-dir \S+[\\/](?:swap-mod|ccc-swap)(?= |$)/, "");

  before(() => {
    sb = makeSandbox();
    const r = sb.install();
    assert.equal(r.status, 0, r.stderr);
    const config = sb.readJson(sb.configPath);
    config.accounts["6"] = { name: "ChatGPT", configDir: "account6", provider: "chatgpt" };
    sb.writeJson(sb.configPath, config);
  });
  after(() => sb.cleanup());

  function signIn() {
    sb.writeJson(join(chatgptDir(), "auth.json"), {
      client_id: "oaiapp_test",
      account: { email: "me@example.com" },
      access_token: "a",
      refresh_token: "r",
      scope: "openid chatgpt.tokens.use.direct",
      plan_usage: true,
      expires_at: Date.now() + 3600000,
    });
    // A fresh list, so launching needs no network.
    sb.writeJson(join(chatgptDir(), "models.json"), { fetchedAt: Date.now(), models: [{ id: "gpt-6.1-sol", name: "GPT-6.1-Sol", efforts: [] }] });
  }
  function signOut() {
    rmSync(chatgptDir(), { recursive: true, force: true });
  }

  test("ccc gpt status, signed out, says how to sign in", () => {
    signOut();
    const r = sb.ccc(["gpt", "status"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /not signed in\. Run: ccc gpt login/);
  });

  test("ccc gpt with nothing after it prints its help", () => {
    const r = sb.ccc(["gpt"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /usage: ccc gpt <command>/);
  });

  test("ccc gpt on|off <n> sets whether a Claude account always gets the GPT models", () => {
    let r = sb.ccc(["gpt", "on", "2"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(sb.readJson(sb.configPath).accounts["2"].gpt, true);
    r = sb.ccc(["gpt", "off", "2"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(sb.readJson(sb.configPath).accounts["2"].gpt, undefined);
    r = sb.ccc(["gpt", "on"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Usage: ccc gpt on <number>/);
  });

  test("ccc gpt sync copies public MCP setup without changing profile permissions", () => {
    sb.writeJson(join(sb.home, ".claude.json"), { mcpServers: { fixture: { type: "http", url: "https://mcp.example.com/rpc" } } });
    const file = join(sb.profilesDir, "account6", "settings.json");
    sb.writeJson(file, { theme: "dark", permissions: { deny: ["Bash(rm *)"] } });
    const r = sb.ccc(["gpt", "sync", "1"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ChatGPT account 6: added 0 plugins, 1 public MCP/);
    assert.deepEqual(sb.readJson(file).permissions, { deny: ["Bash(rm *)"] });
    assert.equal(sb.readJson(join(sb.profilesDir, "account6", ".claude.json")).mcpServers.fixture.url, "https://mcp.example.com/rpc");
    assert.equal(sb.ccc(["gpt", "sync"]).status, 1);
    assert.equal(sb.ccc(["gpt", "sync", "1", "extra"]).status, 1);
  });

  test("logging the ChatGPT account out goes to ChatGPT, not Claude Code", () => {
    signOut();
    const before = sb.calls().length;
    const r = sb.ccc(["logout", "6"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ChatGPT was not signed in/);
    assert.equal(sb.calls().length, before, "claude auth must not run for it");
  });

  test("the ChatGPT account will not start signed out", () => {
    signOut();
    const before = sb.calls().length;
    const r = sb.ccc(["6"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ccc gpt login/);
    assert.equal(sb.calls().length, before);
  });

  test("the ChatGPT account starts Claude Code through the router, in its own profile", () => {
    signIn();
    const r = sb.ccc(["6", "-c"]);
    assert.equal(r.status, 0, r.stderr);
    const call = lastCall(sb);
    assert.equal(call.configDir, join(sb.profilesDir, "account6"));
    assert.match(plain(call.args), /^--settings \S+\.json --dangerously-skip-permissions -c$/);
  });

  test("--gpt adds the GPT models to a Claude account for one launch, and never reaches claude", () => {
    signIn();
    const r = sb.ccc(["2", "--gpt", "-c"]);
    assert.equal(r.status, 0, r.stderr);
    const call = lastCall(sb);
    assert.equal(call.configDir, join(sb.profilesDir, "account2"));
    assert.match(plain(call.args), /^--settings \S+\.json --dangerously-skip-permissions -c$/);

    sb.ccc(["2", "-c"]);
    assert.equal(lastCall(sb).args, "--dangerously-skip-permissions -c", "without --gpt, the account starts directly with the same permission default");
  });

  for (const [name, args] of [
    ["GPT", ["6", "--permission-mode", "plan", "-c"]],
    ["mixed", ["2", "--gpt", "--permission-mode", "plan", "-c"]],
  ]) {
    test(`an explicit permission mode survives ${name} routing`, () => {
      signIn();
      const r = sb.ccc(args);
      assert.equal(r.status, 0, r.stderr);
      assert.match(plain(lastCall(sb).args), /^--settings \S+\.json --permission-mode plan -c$/);
    });
  }

  test("an account whose saved default model is a GPT model starts through the router by itself", () => {
    signIn();
    const settings = join(sb.profilesDir, "account2", "settings.json");
    const saved = sb.readJson(settings);
    sb.writeJson(settings, { ...saved, model: "gpt-6.1-sol" });
    try {
      sb.ccc(["2"]);
      assert.match(plain(lastCall(sb).args), /^--settings \S+\.json --dangerously-skip-permissions$/);
    } finally {
      sb.writeJson(settings, saved);
    }
  });

  test("picking the ChatGPT account in the picker starts it the same way", () => {
    signIn();
    const r = sb.ccc([], { input: "6\n", env: { ...sb.env, CCC_NO_USAGE: "1" } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account6"));
    assert.match(plain(lastCall(sb).args), /^--settings \S+\.json --dangerously-skip-permissions$/);
  });

  test("picking a Claude account with --gpt on the command line works too", () => {
    signIn();
    const r = sb.ccc(["--gpt"], { input: "2\n", env: { ...sb.env, CCC_NO_USAGE: "1" } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lastCall(sb).configDir, join(sb.profilesDir, "account2"));
    assert.match(plain(lastCall(sb).args), /^--settings \S+\.json --dangerously-skip-permissions$/);
  });
});

// ── /swap ────────────────────────────────────────────────────

const SESSION = "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";

// A claude that stands in for Claude Code and, on its first run, for the /swap
// hook inside it: it leaves `request` where ccc said to, then exits the way
// SIGTERM leaves Claude Code. Every run records the /swap environment it got
// and keeps a copy of its --settings file, which ccc deletes on the way out.
function writeSwapStub(sb, { request = null, ageMs = 0, firstExit = 143, laterExit = 0 } = {}) {
  const marker = join(sb.root, "swap-ran");
  const copies = join(sb.root, "swap-settings");
  const lines = [
    "#!/bin/sh",
    `if [ "$1" = "-p" ]; then exec node "${join(sb.stubs, "claude-usage.mjs")}" "$@"; fi`,
    `printf '%s cfg=[%s] args=[%s]\\n' claude "\${CLAUDE_CONFIG_DIR-<unset>}" "$*" >> "$CCC_TEST_CALLS"`,
    `if [ -t 0 ]; then tty=yes; else tty=no; fi`,
    `printf 'swap-env slot=[%s] file=[%s] tty=[%s]\\n' "\${CCC_SLOT-}" "\${CCC_SWAP_FILE-}" "$tty" >> "$CCC_TEST_CALLS"`,
    `n=$(ls "${copies}" 2>/dev/null | wc -l | tr -d ' ')`,
    `if [ "$1" = "--settings" ]; then mkdir -p "${copies}"; cp "$2" "${copies}/$n.json"; fi`,
    `if [ ! -f "${marker}" ]; then`,
    `  : > "${marker}"`,
  ];
  if (request) {
    const json = JSON.stringify({ ...request, at: "__AT__" }).replace('"__AT__"', "%s");
    lines.push(`  printf '${json}' "$(( $(date +%s) * 1000 - ${ageMs} ))" > "$CCC_SWAP_FILE"`);
  }
  lines.push(`  exit ${firstExit}`, "fi", `exit ${laterExit}`);
  const file = join(sb.stubs, "claude");
  writeFileSync(file, lines.join("\n") + "\n");
  chmodSync(file, 0o755);
}

function claudeCalls(sb) {
  return sb.calls().filter((l) => l.startsWith("claude "));
}

describe("/swap carries the conversation to another account", { skip: IS_WINDOWS && "the Windows launcher does not offer /swap" }, () => {
  let sb;
  const env = () => ({ ...sb.env, CCC_NO_USAGE: "1" });
  const fresh = () => {
    sb = makeSandbox();
    const r = sb.install();
    assert.equal(r.status, 0, r.stderr);
  };
  const done = () => sb.cleanup();

  test("/swap <n> reopens it on account n, with its effort and its model, and keeps the other arguments", () => {
    fresh();
    try {
      sb.writeJson(join(sb.profilesDir, "account3", "settings.json"), { model: "opus[1m]" });
      writeSwapStub(sb, { request: { session: SESSION, slot: "2", from: "3", effort: "max" } });

      // The prompt goes before --add-dir, which takes every word after it.
      const r = sb.ccc(["3", "-c", "fix the bug", "--add-dir", "/tmp/a", "/tmp/b"], { env: env() });
      assert.equal(r.status, 0, r.stderr);

      const calls = claudeCalls(sb);
      assert.equal(calls.length, 2, calls.join("\n"));
      assert.deepEqual(parseCall(calls[0]), {
        configDir: join(sb.profilesDir, "account3"),
        args: "--dangerously-skip-permissions -c fix the bug --add-dir /tmp/a /tmp/b",
      });
      // The opening prompt and -c are gone: the conversation already has them.
      assert.deepEqual(parseCall(calls[1]), {
        configDir: join(sb.profilesDir, "account2"),
        args: `--dangerously-skip-permissions --add-dir /tmp/a /tmp/b --resume ${SESSION} --effort max --model opus[1m]`,
      });
      assert.match(r.stderr, /Account 3 \(Client\) -> Account 2 \(Work\): reopening this conversation/);

      const envs = sb.calls().filter((l) => l.startsWith("swap-env "));
      assert.match(envs[0], /slot=\[3\] file=\[\S+ccc-swap\.[^/]+\/request\.json\]/);
      assert.match(envs[1], /slot=\[2\]/);
    } finally {
      done();
    }
  });

  test("each launch gets the hook through its own --settings file, which is gone once ccc exits", () => {
    fresh();
    try {
      writeSwapStub(sb, { request: { session: SESSION, slot: "2", from: "3", effort: null } });
      const r = sb.ccc(["3"], { env: env() });
      assert.equal(r.status, 0, r.stderr);

      const calls = claudeCalls(sb);
      const file = swapSettingsOf(calls[0]);
      assert.ok(file, `no --settings for /swap in: ${calls[0]}`);
      assert.equal(existsSync(dirname(file)), false, "the request folder outlived ccc");
      for (const n of [0, 1]) {
        const copy = sb.readJson(join(sb.root, "swap-settings", `${n}.json`));
        const hook = copy.hooks.UserPromptSubmit[0].hooks[0];
        assert.equal(hook.type, "command");
        assert.match(hook.command, /profiles\.cjs" swap-hook/);
      }
      // No effort recorded: none is passed, so the account starts on its own.
      assert.equal(parseCall(calls[1]).args, `--dangerously-skip-permissions --resume ${SESSION}`);
      // The profile's own settings.json never learns about the hook.
      const settings = join(sb.profilesDir, "account3", "settings.json");
      if (existsSync(settings)) assert.equal(sb.readJson(settings).hooks, undefined);
      // The mod rides along on the same launch, and /swap is its alone.
      assert.match(calls[0], new RegExp(`--plugin-dir ${join(sb.profilesDir, "marketplace", "ccc-swap").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
      for (const dir of ["account3", "account2"]) {
        assert.equal(existsSync(join(sb.profilesDir, dir, "commands", "swap.md")), false);
      }
    } finally {
      done();
    }
  });

  test("/swap on its own asks which account, and the one picked gets the conversation", () => {
    fresh();
    try {
      writeSwapStub(sb, { request: { session: SESSION, slot: null, from: "3", effort: "high" } });
      const r = sb.ccc(["3"], { env: env(), input: "1\n" });
      assert.equal(r.status, 0, r.stderr);
      const calls = claudeCalls(sb);
      assert.equal(calls.length, 2, calls.join("\n"));
      assert.deepEqual(parseCall(calls[1]), {
        configDir: "<unset>",
        args: `--dangerously-skip-permissions --resume ${SESSION} --effort high`,
      });
    } finally {
      done();
    }
  });

  test("cancelling the list reopens the conversation where it was", () => {
    fresh();
    try {
      writeSwapStub(sb, { request: { session: SESSION, slot: null, from: "3", effort: "max" } });
      const r = sb.ccc(["3"], { env: env(), input: "q\n" });
      assert.equal(r.status, 0, r.stderr);
      const calls = claudeCalls(sb);
      assert.equal(calls.length, 2, calls.join("\n"));
      assert.deepEqual(parseCall(calls[1]), {
        configDir: join(sb.profilesDir, "account3"),
        args: `--dangerously-skip-permissions --resume ${SESSION} --effort max`,
      });
      assert.match(r.stderr, /Account 3 \(Client\): reopening this conversation/);
    } finally {
      done();
    }
  });

  test("a request too old to belong to this quit is ignored", () => {
    fresh();
    try {
      writeSwapStub(sb, { request: { session: SESSION, slot: "2", from: "3", effort: "max" }, ageMs: 10 * 60 * 1000 });
      const r = sb.ccc(["3"], { env: env() });
      assert.equal(r.status, 143, "ccc should end with Claude Code's own status");
      assert.equal(claudeCalls(sb).length, 1);
    } finally {
      done();
    }
  });

  test("without /swap, ccc ends with Claude Code's own exit status", () => {
    fresh();
    try {
      writeSwapStub(sb, { firstExit: 7 });
      const r = sb.ccc(["2"], { env: env() });
      assert.equal(r.status, 7);
      assert.equal(claudeCalls(sb).length, 1);
    } finally {
      done();
    }
  });

  test("a --settings of the user's own is merged with the hook, never replaced", () => {
    fresh();
    try {
      writeSwapStub(sb, { firstExit: 0 });
      const theirs = { theme: "dark", hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo mine" }] }] } };
      const r = sb.ccc(["2", "--settings", JSON.stringify(theirs)], { env: env() });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(parseCall(claudeCalls(sb)[0]).args, "--dangerously-skip-permissions");
      const copy = sb.readJson(join(sb.root, "swap-settings", "0.json"));
      assert.equal(copy.theme, "dark");
      assert.equal(copy.hooks.UserPromptSubmit.length, 2);
      assert.equal(copy.hooks.UserPromptSubmit[0].hooks[0].command, "echo mine");
      assert.match(copy.hooks.UserPromptSubmit[1].hooks[0].command, /swap-hook/);
    } finally {
      done();
    }
  });

  test("an older ccc's /swap command file is taken out again; one of the user's own stays", () => {
    fresh();
    try {
      writeSwapStub(sb, { firstExit: 0 });
      const ours = join(sb.profilesDir, "account2", "commands", "swap.md");
      const theirs = join(sb.profilesDir, "account3", "commands", "swap.md");
      mkdirSync(dirname(ours), { recursive: true });
      mkdirSync(dirname(theirs), { recursive: true });
      writeFileSync(ours, "old text <!-- ccc:swap: written by ccc -->");
      writeFileSync(theirs, "my own swap");
      assert.equal(sb.ccc(["2"], { env: env() }).status, 0);
      assert.equal(sb.ccc(["3"], { env: env() }).status, 0);
      assert.equal(existsSync(ours), false);
      assert.equal(readFileSync(theirs, "utf8"), "my own swap");
    } finally {
      done();
    }
  });

  const PYTHON3 = spawnSync("python3", ["-c", "1"], { env: { PATH: "/usr/bin:/bin" } }).status === 0;
  const logins = (a3, a2) => {
    sb.writeJson(join(sb.profilesDir, "account3", ".claude.json"), { oauthAccount: { accountUuid: a3, emailAddress: "client@example.com" } });
    sb.writeJson(join(sb.profilesDir, "account2", ".claude.json"), { oauthAccount: { accountUuid: a2, emailAddress: "work@example.com" } });
  };

  test("onto another Claude login, the conversation reopens through answer-copy.py", { skip: !PYTHON3 && "python3 is not installed" }, () => {
    fresh();
    try {
      logins("uuid-3", "uuid-2");
      writeSwapStub(sb, { request: { session: SESSION, slot: "2", from: "3", effort: "max" } });
      const r = sb.ccc(["3"], { env: env() });
      assert.equal(r.status, 0, r.stderr);
      const envs = sb.calls().filter((l) => l.startsWith("swap-env "));
      assert.match(envs[0], /tty=\[no\]/);
      assert.match(envs[1], /slot=\[2\].*tty=\[yes\]/, "the reopened Claude Code runs in answer-copy.py's terminal");
      assert.match(r.stderr, /Claude Code asks to copy the conversation to work@example\.com: ccc answers for you\./);
      assert.equal(parseCall(claudeCalls(sb)[1]).args, `--dangerously-skip-permissions --resume ${SESSION} --effort max`);
    } finally {
      done();
    }
  });

  test("between slots on one Claude login, or with CCC_SWAP_ANSWER=0, it reopens directly", () => {
    fresh();
    try {
      logins("same", "same");
      writeSwapStub(sb, { request: { session: SESSION, slot: "2", from: "3", effort: null } });
      assert.equal(sb.ccc(["3"], { env: env() }).status, 0);
      assert.match(sb.calls().filter((l) => l.startsWith("swap-env "))[1], /tty=\[no\]/);

      logins("uuid-3", "uuid-2");
      rmSync(join(sb.root, "swap-ran"), { force: true });
      writeFileSync(join(sb.root, "calls.log"), "");
      const r = sb.ccc(["3"], { env: { ...env(), CCC_SWAP_ANSWER: "0" } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(sb.calls().filter((l) => l.startsWith("swap-env "))[1], /tty=\[no\]/);
      assert.match(r.stderr, /choose "Copy to work@example\.com and continue", then Continue/);
    } finally {
      done();
    }
  });

  test("each account gets /swap's plugin once, through claude plugin, and then no --plugin-dir", () => {
    fresh();
    try {
      writeSwapStub(sb, { firstExit: 0 });
      const r = sb.ccc(["2"], { env: { ...env(), CCC_SWAP_PLUGIN: "1" } });
      assert.equal(r.status, 0, r.stderr);
      const calls = claudeCalls(sb);
      const dir = join(sb.profilesDir, "account2");
      const market = join(sb.profilesDir, "marketplace");
      assert.equal(calls[0], `claude cfg=[${dir}] args=[plugin marketplace add ${market}]`);
      assert.equal(calls[1], `claude cfg=[${dir}] args=[plugin install ccc-swap@ccc]`);
      assert.equal(parseCall(calls[2]).args, "--dangerously-skip-permissions");
      assert.doesNotMatch(calls[2], /--plugin-dir/);
    } finally {
      done();
    }
  });

  test("a ccc started from a /swap hand-off answers the copy questions on its first launch", { skip: !PYTHON3 && "python3 is not installed" }, () => {
    fresh();
    try {
      writeSwapStub(sb, { firstExit: 0 });
      const r = sb.ccc(["2", "--resume", SESSION], { env: { ...env(), CCC_ANSWER_COPY: "1" } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(sb.calls().find((l) => l.startsWith("swap-env ")), /tty=\[yes\]/);
    } finally {
      done();
    }
  });

  test("a ccc started inside Claude Code never hands its /swap to the outer one", () => {
    fresh();
    try {
      writeSwapStub(sb, { firstExit: 0 });
      const outer = join(sb.root, "outer", "request.json");
      const r = sb.ccc(["2"], { env: { ...env(), CCC_SWAP_FILE: outer, CCC_SUPERVISOR_PID: "1", CCC_SLOT: "9" } });
      assert.equal(r.status, 0, r.stderr);
      const line = sb.calls().find((l) => l.startsWith("swap-env "));
      assert.match(line, /slot=\[2\] file=\[\S+ccc-swap\.[^/]+\/request\.json\]/);
      assert.ok(!line.includes(outer));
    } finally {
      done();
    }
  });
});
