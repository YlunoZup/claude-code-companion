// Tests for the account picker.
//
// The picker's contract with the shell launchers is narrow and worth pinning:
// the chosen account's number goes to stdout and nothing else does, and the UI
// goes to stderr. The launchers resolve the number to a profile themselves, so
// the ChatGPT account and a Claude account start the same way.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox, stripAnsi, usageAnswer, seedChatgptUsage } from "./helpers.test.mjs";

describe("stdout contract", () => {
  test("choosing an account writes only its number to stdout", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, {
        accounts: { 1: { name: "One", configDir: null }, 2: { name: "Two", configDir: "account2" } },
      });

      const r = sb.node("src/picker.mjs", [], {}, "2\n");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "2");
    } finally {
      sb.cleanup();
    }
  });

  test("choosing the default profile writes its number too", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 1: { name: "One", configDir: null } } });
      const r = sb.node("src/picker.mjs", [], {}, "1\n");
      assert.equal(r.stdout, "1");
    } finally {
      sb.cleanup();
    }
  });

  test("the whole interface goes to stderr, never stdout", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 1: { name: "One", configDir: null } } });
      const r = sb.node("src/picker.mjs", [], {}, "1\n");

      assert.match(r.stderr, /Claude Code Companion/);
      assert.doesNotMatch(r.stdout, /Claude Code Companion/);
      assert.equal(r.stdout.includes("\n"), false, "stdout must be a bare number");
    } finally {
      sb.cleanup();
    }
  });

  test("quitting writes nothing and exits 0", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 1: { name: "One", configDir: null } } });
      const r = sb.node("src/picker.mjs", [], {}, "q\n");
      assert.equal(r.status, 0);
      assert.equal(r.stdout, "");
    } finally {
      sb.cleanup();
    }
  });

  test("an invalid choice re-prompts rather than giving up", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 1: { name: "One", configDir: null } } });
      const r = sb.node("src/picker.mjs", [], {}, "zzz\n1\n");
      assert.match(r.stderr, /Invalid choice/);
      assert.equal(r.stdout, "1");
    } finally {
      sb.cleanup();
    }
  });
});

describe("config handling", () => {
  test("no config.json falls back to the built-in accounts", () => {
    const sb = makeSandbox();
    try {
      const r = sb.node("src/picker.mjs", [], {}, "2\n");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "2");
    } finally {
      sb.cleanup();
    }
  });

  // Falling back to the defaults here would show an account list that is not
  // the user's, and picking from it would launch the wrong profile.
  test("a malformed config.json stops with a message instead of guessing", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, {});
      writeFileSync(sb.configPath, '{"accounts":{"1":{}},}');

      const r = sb.node("src/picker.mjs", [], {}, "1\n");
      assert.equal(r.status, 1);
      assert.equal(r.stdout, "", "must not emit an account");
      assert.match(r.stderr, /could not be read/);
    } finally {
      sb.cleanup();
    }
  });

  test("an entry with no name renders a placeholder, not 'undefined'", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 1: { configDir: null } } });
      const r = sb.node("src/picker.mjs", [], {}, "1\n");
      assert.doesNotMatch(stripAnsi(r.stderr), /undefined/);
      assert.match(stripAnsi(r.stderr), /Account 1/);
    } finally {
      sb.cleanup();
    }
  });

  test("slots past 9 are listed and selectable", () => {
    const sb = makeSandbox();
    try {
      const accounts = {};
      for (let i = 1; i <= 12; i++) {
        accounts[i] = { name: `Account ${i}`, configDir: i === 1 ? null : `account${i}` };
      }
      sb.writeJson(sb.configPath, { accounts });

      const r = sb.node("src/picker.mjs", [], {}, "12\n");
      assert.equal(r.stdout, "12");
    } finally {
      sb.cleanup();
    }
  });
});

describe("box rendering", () => {
  // Terminal display width of the box-drawing and emoji characters is
  // terminal-dependent, so this pins only the invariant that does not depend on
  // any of that: the frame must stay rectangular for plain ASCII content.
  test("a very long account name does not widen the box", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, {
        accounts: { 1: { name: "N".repeat(200), configDir: null } },
      });

      const r = sb.node("src/picker.mjs", [], {}, "1\n");
      const rows = stripAnsi(r.stderr)
        .split("\n")
        .filter((l) => l.includes("┃"));

      assert.ok(rows.length > 0, "expected some box rows");
      const widths = new Set(rows.map((l) => l.length));
      assert.equal(widths.size, 1, `box rows have inconsistent widths: ${[...widths].join(", ")}`);
    } finally {
      sb.cleanup();
    }
  });
});

describe("credential detection", () => {
  // No real credentials anywhere: an empty sandbox means no Keychain entry and
  // no .credentials.json, so every account must read as not logged in.
  test("a profile with no credentials reads as not logged in", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 2: { name: "Two", configDir: "account2" } } });
      const r = sb.node("src/picker.mjs", [], {}, "2\n");
      assert.match(stripAnsi(r.stderr), /not logged in/);
    } finally {
      sb.cleanup();
    }
  });

  test("a legacy .credentials.json file is detected without any Keychain access", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 2: { name: "Two", configDir: "account2" } } });
      sb.writeJson(join(sb.profilesDir, "account2", ".credentials.json"), {
        claudeAiOauth: { subscriptionType: "claude_pro" },
      });

      const r = sb.node("src/picker.mjs", [], {}, "2\n");
      const ui = stripAnsi(r.stderr);
      assert.match(ui, /Claude Pro/);
      assert.doesNotMatch(ui, /not logged in/);
    } finally {
      sb.cleanup();
    }
  });

  test("the plan tier is read from .claude.json when present", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 2: { name: "Two", configDir: "account2" } } });
      sb.writeJson(join(sb.profilesDir, "account2", ".credentials.json"), { claudeAiOauth: {} });
      sb.writeJson(join(sb.profilesDir, "account2", ".claude.json"), {
        oauthAccount: {
          emailAddress: "someone@example.com",
          organizationRateLimitTier: "default_claude_max_20x",
        },
      });

      const r = sb.node("src/picker.mjs", [], {}, "2\n");
      const ui = stripAnsi(r.stderr);
      assert.match(ui, /Claude Max 20x/);
      assert.match(ui, /someone@example\.com/);
    } finally {
      sb.cleanup();
    }
  });
});

describe("live usage", () => {
  const MINUTE = 60000;
  const usageCalls = (sb) => sb.calls().filter((l) => l.startsWith("claude-usage "));

  function workAccount(sb, answer) {
    sb.writeJson(sb.configPath, { accounts: { 2: { name: "Work", configDir: "account2" } } });
    sb.signIn("account2", { email: "work@example.com", accountUuid: "uuid-work" });
    sb.setUsage({ account2: answer });
  }

  test("shows how much of each limit is left, and when it resets", () => {
    const sb = makeSandbox();
    try {
      const now = Date.now();
      workAccount(
        sb,
        usageAnswer({
          fiveHour: 25,
          weekly: 60,
          fiveHourReset: now + 130 * MINUTE,
          weeklyReset: now + (77 * 60 + 30) * MINUTE,
        })
      );

      const r = sb.node("src/picker.mjs", [], {}, "q\n");
      const ui = stripAnsi(r.stderr);

      assert.equal(r.status, 0, r.stderr);
      assert.match(ui, /work@example\.com/);
      assert.match(ui, /5h\s+████████░░\s+75% left · resets in 2h \d+m/);
      assert.match(ui, /week\s+████░░░░░░\s+40% left · resets in 3d 5h/);
    } finally {
      sb.cleanup();
    }
  });

  // A 5-hour window that has not started reports no reset time.
  test("a window that has not started shows as full, with no reset time", () => {
    const sb = makeSandbox();
    try {
      workAccount(sb, usageAnswer({ fiveHour: 0, weekly: 100, weeklyReset: Date.now() + 26 * 60 * MINUTE }));
      const ui = stripAnsi(sb.node("src/picker.mjs", [], {}, "q\n").stderr);
      assert.match(ui, /5h\s+██████████ 100% left\s/);
      assert.match(ui, /week\s+░░░░░░░░░░\s+0% left · resets in 1d \dh/);
    } finally {
      sb.cleanup();
    }
  });

  test("an account that is not signed in is not asked, and says how to sign in", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 2: { name: "Two", configDir: "account2" } } });
      const ui = stripAnsi(sb.node("src/picker.mjs", [], {}, "q\n").stderr);
      assert.match(ui, /not logged in\s+·\s+ccc login 2/);
      assert.deepEqual(usageCalls(sb), []);
    } finally {
      sb.cleanup();
    }
  });

  // Two slots on one Claude account share its limits — worth saying, since
  // their names suggest otherwise — and need asking about only once.
  test("a slot signed into the same account as an earlier one says so", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, {
        accounts: { 2: { name: "Work", configDir: "account2" }, 3: { name: "Client", configDir: "account3" } },
      });
      sb.signIn("account2", { email: "me@example.com", accountUuid: "uuid-same" });
      sb.signIn("account3", { email: "me@example.com", accountUuid: "uuid-same" });
      sb.setUsage({ account2: usageAnswer({ weekly: 10 }), account3: usageAnswer({ weekly: 99 }) });

      const ui = stripAnsi(sb.node("src/picker.mjs", [], {}, "q\n").stderr);

      assert.match(ui, /\[3\]\s+●\s+Client\s+same login as \[2\]/);
      assert.doesNotMatch(ui, /\[2\][^\n]*same login/);
      assert.equal((ui.match(/90% left/g) || []).length, 2, "both slots show the one answer");
      assert.equal(usageCalls(sb).length, 1, "the shared account is asked once");
    } finally {
      sb.cleanup();
    }
  });

  test("usage that could not be fetched says why", () => {
    const sb = makeSandbox();
    try {
      workAccount(sb, { __error: "Unknown request subtype" });
      const ui = stripAnsi(sb.node("src/picker.mjs", [], {}, "q\n").stderr);
      assert.match(ui, /usage unavailable: Unknown request subtype/);
    } finally {
      sb.cleanup();
    }
  });

  test("CCC_NO_USAGE leaves usage out entirely", () => {
    const sb = makeSandbox();
    try {
      workAccount(sb, usageAnswer({ weekly: 60 }));
      const ui = stripAnsi(sb.node("src/picker.mjs", [], { CCC_NO_USAGE: "1" }, "q\n").stderr);
      assert.doesNotMatch(ui, /% left/);
      assert.deepEqual(usageCalls(sb), []);
    } finally {
      sb.cleanup();
    }
  });

  test("r asks for the usage again", () => {
    const sb = makeSandbox();
    try {
      workAccount(sb, usageAnswer({ weekly: 60 }));
      const r = sb.node("src/picker.mjs", [], {}, "r\nq\n");
      assert.equal(r.status, 0, r.stderr);
      assert.equal(usageCalls(sb).length, 2);
      assert.equal((stripAnsi(r.stderr).match(/Claude Code Companion/g) || []).length, 2, "drawn again");
    } finally {
      sb.cleanup();
    }
  });

  test("the box stays rectangular with usage rows in it", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, {
        accounts: {
          2: { name: "W".repeat(80), configDir: "account2" },
          3: { name: "C".repeat(80), configDir: "account3" },
        },
      });
      sb.signIn("account2", { email: `${"e".repeat(70)}@example.com`, accountUuid: "u", tier: "default_claude_max_20x" });
      sb.signIn("account3", { email: "x@example.com", accountUuid: "u" });
      sb.setUsage({ account2: usageAnswer({ fiveHour: 3, weekly: 100, weeklyReset: Date.now() + 1e9 }) });

      const rows = stripAnsi(sb.node("src/picker.mjs", [], {}, "q\n").stderr)
        .split("\n")
        .filter((l) => l.includes("┃"));
      const widths = new Set(rows.map((l) => l.length));
      assert.equal(widths.size, 1, `box rows have inconsistent widths: ${[...widths].join(", ")}`);
    } finally {
      sb.cleanup();
    }
  });
});

describe("--list", () => {
  test("prints the overview to stdout and exits without a prompt", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 2: { name: "Work", configDir: "account2" } } });
      sb.signIn("account2", { email: "work@example.com" });
      sb.setUsage({ account2: usageAnswer({ weekly: 60 }) });

      const r = sb.node("src/picker.mjs", ["--list"], {}, "");

      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Claude Code Companion/);
      assert.match(r.stdout, /40% left/);
      assert.doesNotMatch(r.stderr, /Select account/);
    } finally {
      sb.cleanup();
    }
  });

  // Piped or redirected, colour codes would only get in the way.
  test("has no colour codes when stdout is not a terminal", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 1: { name: "One", configDir: null } } });
      const r = sb.node("src/picker.mjs", ["--list"], {}, "");
      assert.equal(r.stdout.includes("\x1b["), false);
    } finally {
      sb.cleanup();
    }
  });
});

describe("--json", () => {
  test("prints the accounts and what each has left as data, for /swap's list", () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 2: { name: "Work", configDir: "account2" }, 3: { name: "Client", configDir: "account3" } } });
      sb.signIn("account2", { email: "work@example.com" });
      sb.setUsage({ account2: usageAnswer({ fiveHour: 10, weekly: 60 }) });

      const r = sb.node("src/picker.mjs", ["--json"], {}, "");
      assert.equal(r.status, 0, r.stderr);
      const rows = JSON.parse(r.stdout);
      assert.deepEqual(rows[0], { key: "2", name: "Work", ready: true, gpt: false, sameAs: null, fiveHourLeft: 90, weekLeft: 40 });
      assert.deepEqual(rows[1], { key: "3", name: "Client", ready: false, gpt: false, sameAs: null, fiveHourLeft: null, weekLeft: null });
    } finally {
      sb.cleanup();
    }
  });
});

describe("independent ChatGPT accounts", () => {
  function configure(sb) {
    sb.writeJson(sb.configPath, {
      accounts: {
        6: { name: "Primary", configDir: "account6", provider: "chatgpt" },
        7: { name: "Loopsmiths", configDir: "account7", provider: "chatgpt", chatgptProfile: "7" },
      },
    });
  }

  function seed(sb, profile, email, left, planType) {
    seedChatgptUsage(sb, {
      status: "ok", planType, fetchedAt: Date.now(),
      windows: [{ label: "week", minutes: 10080, used: 100 - left, left, resetsAt: Date.now() + 86400000 }],
    }, { profile, email });
  }

  test("each slot shows only its own identity, plan and usage, even with an inherited GPT profile", () => {
    const sb = makeSandbox();
    try {
      configure(sb);
      seed(sb, "default", "primary@example.com", 91, "pro");
      seed(sb, "7", "loops@example.com", 34, "plus");
      const r = sb.node("src/picker.mjs", ["--list"], { CCC_GPT_PROFILE: "7" });
      assert.equal(r.status, 0, r.stderr);
      const ui = stripAnsi(r.stdout);
      const primary = ui.slice(ui.indexOf("[6]"), ui.indexOf("[7]"));
      const independent = ui.slice(ui.indexOf("[7]"));
      assert.match(primary, /primary@example\.com\s+·\s+ChatGPT Pro 200/);
      assert.match(primary, /91% left/);
      assert.doesNotMatch(primary, /loops@example\.com|34% left/);
      assert.match(independent, /loops@example\.com\s+·\s+ChatGPT Plus/);
      assert.match(independent, /34% left/);
      assert.doesNotMatch(independent, /primary@example\.com|91% left/);
      assert.equal(sb.node("src/picker.mjs", [], { CCC_NO_USAGE: "1" }, "7\n").stdout, "7");
    } finally { sb.cleanup(); }
  });

  for (const signedIn of ["default", "7"]) {
    test(`a signed-out slot cannot borrow the ${signedIn} identity or limits`, () => {
      const sb = makeSandbox();
      try {
        configure(sb);
        seed(sb, signedIn, "signed-in@example.com", 83, "pro");
        const r = sb.node("src/picker.mjs", ["--list"], { CCC_GPT_PROFILE: signedIn });
        assert.equal(r.status, 0, r.stderr);
        const ui = stripAnsi(r.stdout);
        const signedOut = signedIn === "default" ? "7" : "6";
        const section = signedOut === "7" ? ui.slice(ui.indexOf("[7]")) : ui.slice(ui.indexOf("[6]"), ui.indexOf("[7]"));
        assert.match(section, /not logged in/);
        assert.doesNotMatch(section, /signed-in@example\.com|83% left/);
        const login = signedOut === "7" ? /ccc login 7/ : /ccc gpt login/;
        assert.match(section, login);
        const pick = sb.node("src/picker.mjs", [], { CCC_NO_USAGE: "1" }, `${signedOut}\n`);
        assert.equal(pick.status, 0, pick.stderr);
        assert.equal(pick.stdout, "");
        assert.match(stripAnsi(pick.stderr), login);
      } finally { sb.cleanup(); }
    });
  }
});

describe("the ChatGPT account", () => {
  const usageCalls = (sb) => sb.calls().filter((l) => l.startsWith("claude-usage "));

  function setUp(sb, { signedIn = true } = {}) {
    sb.writeJson(sb.configPath, {
      accounts: {
        2: { name: "Work", configDir: "account2", gpt: true },
        6: { name: "ChatGPT", configDir: "account6", provider: "chatgpt" },
      },
    });
    sb.signIn("account2", { email: "work@example.com", accountUuid: "uuid-work" });
    sb.setUsage({ account2: usageAnswer({ fiveHour: 10, weekly: 20 }) });
    if (signedIn) {
      sb.writeJson(join(sb.profilesDir, "chatgpt", "auth.json"), {
        client_id: "oaiapp_test",
        account: { email: "me@example.com" },
        access_token: "a",
        refresh_token: "r",
        plan_usage: true,
        expires_at: Date.now() + 3600000,
      });
    }
  }

  test("shows who it is signed in as, and that it runs on the ChatGPT plan", () => {
    const sb = makeSandbox();
    try {
      setUp(sb);
      const ui = stripAnsi(sb.node("src/picker.mjs", ["--list"]).stdout);
      assert.match(ui, /\[6\]\s+●\s+ChatGPT/);
      assert.match(ui, /me@example\.com\s+·\s+ChatGPT/);
      assert.match(ui, /GPT models in Claude Code, on your ChatGPT plan/);
      assert.match(ui, /app cap: chatgpt\.com\/settings\/usage/);
    } finally {
      sb.cleanup();
    }
  });

  test("its usage is not asked of Claude Code, whose limits are not ChatGPT's", () => {
    const sb = makeSandbox();
    try {
      setUp(sb);
      sb.node("src/picker.mjs", ["--list"]);
      const asked = usageCalls(sb);
      assert.equal(asked.length, 1, asked.join("\n"));
      assert.match(asked[0], /account2/);
    } finally {
      sb.cleanup();
    }
  });

  test("a Claude account that always gets the GPT models says so", () => {
    const sb = makeSandbox();
    try {
      setUp(sb);
      assert.match(stripAnsi(sb.node("src/picker.mjs", ["--list"]).stdout), /\[2\]\s+●\s+Work\s+\+ GPT models/);
    } finally {
      sb.cleanup();
    }
  });

  test("signed out, it says how to sign in, and picking it starts nothing", () => {
    const sb = makeSandbox();
    try {
      setUp(sb, { signedIn: false });
      const list = stripAnsi(sb.node("src/picker.mjs", ["--list"]).stdout);
      assert.match(list, /not logged in\s+·\s+ccc gpt login/);
      const r = sb.node("src/picker.mjs", [], { CCC_NO_USAGE: "1" }, "6\n");
      assert.equal(r.status, 0);
      assert.equal(r.stdout, "");
      assert.match(stripAnsi(r.stderr), /not signed in to ChatGPT yet\. Run: ccc gpt login/);
    } finally {
      sb.cleanup();
    }
  });

  test("picking it signed in hands its number to the launcher", () => {
    const sb = makeSandbox();
    try {
      setUp(sb);
      assert.equal(sb.node("src/picker.mjs", [], { CCC_NO_USAGE: "1" }, "6\n").stdout, "6");
    } finally {
      sb.cleanup();
    }
  });
});

for (const [plan, label] of [
  ["prolite", "ChatGPT Pro 100"],
  ["pro", "ChatGPT Pro 200"],
  ["promax", "ChatGPT Pro 500"],
  ["plus", "ChatGPT Plus"],
  ["go", "ChatGPT Go"],
]) {
  test(`the picker identifies ${label} from the reported plan`, () => {
    const sb = makeSandbox();
    try {
      sb.writeJson(sb.configPath, { accounts: { 6: { name: "ChatGPT", configDir: "account6", provider: "chatgpt" } } });
      seedChatgptUsage(sb, { status: "ok", planType: plan, windows: [], fetchedAt: Date.now() });
      const result = sb.node("src/picker.mjs", ["--list"]);
      assert.equal(result.status, 0, result.stderr);
      const ui = stripAnsi(result.stdout);
      assert.ok(ui.includes(`me@example.com  ·  ${label}`), ui);
      assert.match(ui, /\[6\]\s+●\s+ChatGPT/);
    } finally { sb.cleanup(); }
  });
}

test("the ChatGPT account shows the plan's usage as Codex last reported it", () => {
  const sb = makeSandbox();
  try {
    sb.writeJson(sb.configPath, { accounts: { 6: { name: "ChatGPT", configDir: "account6", provider: "chatgpt" } } });
    seedChatgptUsage(sb, {
      status: "ok",
      planType: "pro",
      windows: [{ label: "week", minutes: 10080, used: 4, left: 96, resetsAt: Date.now() + 5 * 86400000 + 3600000 }],
      fetchedAt: Date.now() - 20 * 60000,
    });
    const ui = stripAnsi(sb.node("src/picker.mjs", ["--list"]).stdout);
    assert.match(ui, /me@example\.com\s+·\s+ChatGPT Pro 200\b/);
    assert.match(ui, /week\s+█+░*\s+96% left · resets in 5d/);
    assert.match(ui, /Codex allowance, not ccc's app cap/);
    assert.match(ui, /cached · 2[01]m ago/);
  } finally {
    sb.cleanup();
  }
});
