// Tests for translate.cjs: Claude Code's Messages API to OpenAI's Responses API
// and back. Plain data in, plain data out — no network.
//
// The shapes on the OpenAI side are the ones its endpoint was seen to send and
// accept when the router was built: the answer arrives only as stream events
// (with nothing stored, response.completed lists no output), reasoning comes as
// an encrypted blob, and input items carry no ids.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import translate from "../src/translate.cjs";

const { REASONING_MARK, toResponsesRequest, StreamTranslator, toAnthropicError, clampEffort, chooseEffort, estimateTokens, toUsage } = translate;

const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const opts = (more = {}) => ({ model: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", efforts: EFFORTS, ...more });

function body(more = {}) {
  return {
    model: "gpt-6.1-sol",
    max_tokens: 32000,
    stream: true,
    system: [
      { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.310; cc_entrypoint=cli;" },
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Be careful." },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    metadata: { user_id: JSON.stringify({ device_id: "d", account_uuid: "", session_id: "session-123" }) },
    thinking: { type: "adaptive", display: "updates" },
    output_config: { effort: "high" },
    context_management: { edits: [] },
    ...more,
  };
}

// Feed a list of Responses events through a translator, collecting what it emits.
function run(events, { model = "gpt-6.1-sol", names } = {}) {
  const emitted = [];
  const t = new StreamTranslator({ model, names, messageId: "msg_test", emit: (event, data) => emitted.push({ event, data }) });
  t.start();
  for (const e of events) t.handle(e);
  return { t, emitted, types: emitted.map((e) => e.event) };
}

describe("the request", () => {
  test("the system prompt becomes instructions, with a note in front and Anthropic's billing line left out", () => {
    const { request } = toResponsesRequest(body(), opts());
    assert.match(request.instructions, /^You are GPT-6\.1-Sol \(gpt-6\.1-sol\), an OpenAI model, running inside Claude Code/);
    assert.match(request.instructions, /say GPT-6\.1-Sol\.\n\nYou are Claude Code/);
    assert.match(request.instructions, /Be careful\.\n\nGPT routing efficiency:/);
    assert.match(request.instructions, /full main-session history/);
    assert.match(request.instructions, /Subject to security and project requirements/);
    assert.doesNotMatch(request.instructions, /billing-header/);
  });

  test("a plain string system prompt works too", () => {
    const { request } = toResponsesRequest(body({ system: "Only this." }), opts());
    assert.match(request.instructions, /\n\nOnly this\.\n\nGPT routing efficiency:/);
  });

  test("nothing is stored at OpenAI, the answer streams, and Anthropic-only fields stay behind", () => {
    const { request } = toResponsesRequest(body({ temperature: 1, top_k: 5 }), opts());
    assert.equal(request.store, false);
    assert.equal(request.stream, true);
    for (const field of ["max_tokens", "metadata", "temperature", "top_k", "context_management", "thinking", "output_config", "system", "messages"]) {
      assert.equal(field in request, false, `${field} must not be sent`);
    }
  });

  test("asks for the encrypted reasoning, so the next turn can send it back", () => {
    const { request } = toResponsesRequest(body(), opts());
    assert.deepEqual(request.include, ["reasoning.encrypted_content"]);
  });

  test("a stable prompt-cache key comes from the session, and says nothing about it", () => {
    const a = toResponsesRequest(body(), opts()).request.prompt_cache_key;
    const b = toResponsesRequest(body({ messages: [{ role: "user", content: "other" }] }), opts()).request.prompt_cache_key;
    assert.match(a, /^ccc-[0-9a-f]{32}$/);
    assert.equal(a, b, "the same session must keep the same key");
    assert.doesNotMatch(a, /session-123/);
    const other = toResponsesRequest(body({ metadata: { user_id: JSON.stringify({ session_id: "another" }) } }), opts()).request.prompt_cache_key;
    assert.notEqual(a, other);
  });

  test("fields the endpoint refused earlier are left out", () => {
    const omit = new Set(["include", "prompt_cache_key", "reasoning.summary"]);
    const { request } = toResponsesRequest(body(), opts({ omit }));
    assert.equal("include" in request, false);
    assert.equal("prompt_cache_key" in request, false);
    assert.equal("summary" in request.reasoning, false);
  });
});

describe("effort", () => {
  test("Claude Code's effort maps across directly, with summaries when it shows thinking", () => {
    const { request } = toResponsesRequest(body(), opts());
    assert.deepEqual(request.reasoning, { effort: "high", summary: "auto" });
  });

  test("no summaries when Claude Code has thinking display turned off", () => {
    const { request } = toResponsesRequest(body({ thinking: { type: "adaptive", display: "omitted" } }), opts());
    assert.deepEqual(request.reasoning, { effort: "high" });
  });

  test("thinking turned off — a background request — becomes the weakest effort", () => {
    const { request } = toResponsesRequest(body({ thinking: { type: "disabled" }, output_config: { effort: "high" } }), opts());
    assert.deepEqual(request.reasoning, { effort: "low" });
  });

  test("an older thinking budget becomes the nearest effort", () => {
    const b = (budget) => chooseEffort({ thinking: { type: "enabled", budget_tokens: budget } }, EFFORTS);
    assert.equal(b(1024), "low");
    assert.equal(b(8000), "medium");
    assert.equal(b(20000), "high");
    assert.equal(b(64000), "xhigh");
  });

  test("with nothing to go by, medium", () => {
    assert.equal(chooseEffort({}, EFFORTS), "medium");
  });

  test("an effort the model lacks steps down to the nearest it has", () => {
    assert.equal(clampEffort("xhigh", ["low", "medium", "high"]), "high");
    assert.equal(clampEffort("max", ["low", "medium", "high", "xhigh", "max"]), "max");
    assert.equal(clampEffort("low", ["medium", "high"]), "medium", "below its weakest gives its weakest");
    assert.equal(clampEffort("high", []), "high", "no list passes it as it is");
  });
});

describe("the conversation", () => {
  test("user and assistant text become typed messages, in order", () => {
    const { request } = toResponsesRequest(
      body({
        messages: [
          { role: "user", content: "plain string" },
          { role: "assistant", content: [{ type: "text", text: "answer" }] },
          { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
        ],
      }),
      opts()
    );
    assert.deepEqual(request.input, [
      { type: "message", role: "user", content: [{ type: "input_text", text: "plain string" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "a" }, { type: "input_text", text: "b" }] },
    ]);
  });

  test("a tool call and its result become a function call and its output, ids kept", () => {
    const { request } = toResponsesRequest(
      body({
        messages: [
          { role: "user", content: "list files" },
          { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "toolu_01abc", name: "Bash", input: { command: "ls" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01abc", content: [{ type: "text", text: "a.txt" }] }, { type: "text", text: "<system-reminder>x</system-reminder>" }] },
        ],
      }),
      opts()
    );
    assert.deepEqual(request.input.slice(1), [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Looking." }] },
      { type: "function_call", call_id: "toolu_01abc", name: "Bash", arguments: '{"command":"ls"}' },
      { type: "function_call_output", call_id: "toolu_01abc", output: "a.txt" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "<system-reminder>x</system-reminder>" }] },
    ]);
  });

  test("an empty tool result still says something", () => {
    const { request } = toResponsesRequest(body({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "" }] }] }), opts());
    assert.deepEqual(request.input, [{ type: "function_call_output", call_id: "t1", output: "(no output)" }]);
  });

  test("images a tool returned follow in a message of their own", () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
    const { request } = toResponsesRequest(
      body({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "screenshot" }, image] }] }] }),
      opts()
    );
    assert.deepEqual(request.input, [
      { type: "function_call_output", call_id: "t1", output: "screenshot" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "The tool calls above returned these:" }, { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "auto" }] },
    ]);
  });

  test("images and documents the user attached go along", () => {
    const { request } = toResponsesRequest(
      body({
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
              { type: "document", title: "spec.pdf", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } },
              { type: "document", title: "notes", source: { type: "text", media_type: "text/plain", data: "remember this" } },
            ],
          },
        ],
      }),
      opts()
    );
    assert.deepEqual(request.input[0].content, [
      { type: "input_image", image_url: "https://example.com/a.png", detail: "auto" },
      { type: "input_file", filename: "spec.pdf", file_data: "data:application/pdf;base64,JVBERi0=" },
      { type: "input_text", text: "notes\n\nremember this" },
    ]);
  });

  test("GPT reasoning carried in a thinking block goes back as a reasoning item, without an id", () => {
    const { request } = toResponsesRequest(
      body({
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Weighing it up.", signature: `${REASONING_MARK}rs_123:ENCRYPTED==` },
              { type: "tool_use", id: "call_1", name: "Read", input: { file_path: "/a" } },
            ],
          },
        ],
      }),
      opts()
    );
    assert.deepEqual(request.input[1], { type: "reasoning", summary: [{ type: "summary_text", text: "Weighing it up." }], encrypted_content: "ENCRYPTED==" });
    assert.equal(request.input[2].type, "function_call");
  });

  test("a Claude model's thinking, and Anthropic's own tool blocks, are left out", () => {
    const { request } = toResponsesRequest(
      body({
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Claude's", signature: "EqQBCkYIBRgCKkB..." },
              { type: "redacted_thinking", data: "abc" },
              { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} },
              { type: "text", text: "done" },
            ],
          },
        ],
      }),
      opts()
    );
    assert.deepEqual(request.input[1], { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] });
    assert.equal(request.input.length, 2);
  });

  test("reasoning with nothing after it in its turn is dropped, as OpenAI wants it paired", () => {
    const { request } = toResponsesRequest(
      body({ messages: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: `${REASONING_MARK}rs_1:ENC` }] }] }),
      opts()
    );
    assert.deepEqual(request.input.map((i) => i.type), ["message"]);
  });
});

describe("tools", () => {
  const tools = [
    { name: "Bash", description: "Run a command", input_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { command: { type: "string" } } } },
    { name: "DeferredToolPlaceholder", description: "never call", input_schema: { type: "object", properties: {} }, defer_loading: true },
    { type: "web_search_20250305", name: "web_search", max_uses: 5 },
    { name: "mcp__server.with.dots__a_rather_long_tool_name_that_goes_on_and_on_and_on", description: "d", input_schema: { type: "object" } },
  ];

  // The long-named tool, wherever it lands in the list.
  const longOne = (request) => request.tools.find((t) => t.type === "function" && t.name !== "Bash");

  test("Claude Code's tools become functions; tools not loaded yet are left out", () => {
    const { request } = toResponsesRequest(body({ tools }), opts());
    assert.deepEqual(request.tools.map((t) => t.type), ["function", "function", "web_search"]);
    assert.deepEqual(request.tools[0], {
      type: "function",
      name: "Bash",
      description: "Run a command",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      strict: false,
    });
    assert.ok(!request.tools.some((t) => t.name === "DeferredToolPlaceholder"));
  });

  test("a name OpenAI would refuse is shortened, the same way every time, and maps back", () => {
    const first = toResponsesRequest(body({ tools }), opts());
    const second = toResponsesRequest(body({ tools }), opts());
    const sent = longOne(first.request).name;
    assert.match(sent, /^[A-Za-z0-9_-]{1,64}$/);
    assert.equal(longOne(second.request).name, sent);
    assert.equal(first.names.original(sent), tools[3].name);
    assert.equal(first.names.original("Bash"), "Bash");
  });

  test("the history's calls to such a tool use the same shortened name", () => {
    const { request } = toResponsesRequest(
      body({ tools, messages: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: tools[3].name, input: {} }] }] }),
      opts()
    );
    assert.equal(request.input[1].name, longOne(request).name);
  });

  // Claude Code keeps a loaded tool marked defer_loading and leaves it to
  // Anthropic's servers to make it callable once ToolSearch has referenced it.
  test("a deferred tool counts once ToolSearch has loaded it in the conversation", () => {
    const deferred = [
      { name: "ToolSearch", description: "find tools", input_schema: { type: "object", properties: { query: { type: "string" } } } },
      { name: "WebFetch", description: "fetch", input_schema: { type: "object" }, defer_loading: true },
      { name: "NotebookEdit", description: "edit", input_schema: { type: "object" }, defer_loading: true },
      { name: "DeferredToolPlaceholder", description: "never call", input_schema: { type: "object" }, defer_loading: true },
    ];
    const before = toResponsesRequest(body({ tools: deferred, messages: [{ role: "user", content: "fetch it" }] }), opts()).request;
    assert.deepEqual(before.tools.map((t) => t.name), ["ToolSearch"]);

    const messages = [
      { role: "user", content: "fetch it" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: { query: "select:WebFetch" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "tool_reference", tool_name: "WebFetch" }] }] },
    ];
    const after = toResponsesRequest(body({ tools: deferred, messages }), opts()).request;
    assert.deepEqual(after.tools, before.tools);
    assert.deepEqual(after.input.slice(0, before.input.length), before.input);
    assert.equal(after.input[2].output, "Tool WebFetch is loaded and can be called now.");
    assert.equal(after.input[3].type, "additional_tools");
    assert.equal(after.input[3].role, "developer");
    assert.deepEqual(after.input[3].tools.map((t) => t.name), ["WebFetch"]);
  });

  test("successive discoveries append definitions once, without rewriting earlier input", () => {
    const tools = [
      { name: "ToolSearch", input_schema: { type: "object" } },
      { name: "Fetch", input_schema: { type: "object" }, defer_loading: true },
      { name: "Inspect", input_schema: { type: "object" }, defer_loading: true },
    ];
    const discovery = (id, names) => [
      { role: "assistant", content: [{ type: "tool_use", id, name: "ToolSearch", input: { query: names.join(",") } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: names.map(tool_name => ({ type: "tool_reference", tool_name })) }] },
    ];
    const messages = [{ role: "user", content: "inspect the reference" }, ...discovery("t1", ["Fetch"])];
    const first = toResponsesRequest(body({ tools, messages }), opts()).request;
    const next = toResponsesRequest(body({ tools: [...tools].reverse(), messages: [...messages, ...discovery("t2", ["Inspect", "Fetch", "Unavailable"])] }), opts()).request;
    assert.deepEqual(next.tools, first.tools);
    assert.deepEqual(next.input.slice(0, first.input.length), first.input);
    assert.deepEqual(next.input.filter(i => i.type === "additional_tools").flatMap(i => i.tools.map(t => t.name)), ["Fetch", "Inspect"]);
    const revoked = toResponsesRequest(body({ tools: tools.filter(t => t.name !== "Fetch"), messages }), opts()).request;
    assert.equal(revoked.input.some(i => i.type === "additional_tools"), false, "current request permissions determine which tools can be offered");
    const fallback = toResponsesRequest(body({ tools, messages, tool_choice: { type: "tool", name: "Fetch", disable_parallel_tool_use: true } }), opts({ omit: new Set(["additional_tools"]) })).request;
    assert.equal(fallback.input.some(i => i.type === "additional_tools"), false);
    assert.deepEqual(fallback.tools.map(t => t.name), ["Fetch", "ToolSearch"]);
    assert.deepEqual(fallback.tool_choice, { type: "function", name: "Fetch" });
    assert.equal(fallback.parallel_tool_calls, false);
  });

  test("object-key and tool ordering do not churn the prompt or reduce reasoning", () => {
    const schema = { type: "object", properties: { z: { type: "string", enum: ["z", "a"] }, a: { type: "number" } }, required: ["z", "a"] };
    const reordered = { required: ["z", "a"], properties: { a: { type: "number" }, z: { enum: ["z", "a"], type: "string" } }, type: "object" };
    const make = (input_schema, input) => body({
      tools: [{ name: "Z", input_schema }, { name: "A", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "Keep every part of this history." },
        { role: "assistant", content: [{ type: "tool_use", id: "call", name: "Z", input }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call", content: "complete original output" }] },
      ],
      output_config: { effort: "max", format: { type: "json_schema", schema: input_schema } },
    });
    const a = make(schema, { z: "z", a: 1 });
    const b = make(reordered, { a: 1, z: "z" });
    b.tools.reverse();
    const snapshot = JSON.stringify(a);
    const one = toResponsesRequest(a, opts()).request;
    const two = toResponsesRequest(b, opts()).request;
    assert.equal(JSON.stringify(one), JSON.stringify(two));
    assert.equal(JSON.stringify(a), snapshot, "normalization must not mutate caller data");
    assert.equal(one.reasoning.effort, "max");
    assert.deepEqual(one.include, ["reasoning.encrypted_content"]);
    assert.equal(one.store, false);
    assert.equal(one.input[0].content[0].text, "Keep every part of this history.");
    assert.equal(one.input[2].output, "complete original output");
  });

  test("schema normalization preserves literal prototype keys as data", () => {
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"]}');
    const { request } = toResponsesRequest(body({ tools: [{ name: "Fixture", input_schema: schema }] }), opts());
    assert.equal(Object.hasOwn(request.tools[0].parameters.properties, "__proto__"), true);
    assert.deepEqual(request.tools[0].parameters, schema);
    assert.equal(Object.getPrototypeOf(request.tools[0].parameters.properties), Object.prototype);
  });

  test("Anthropic's web search becomes OpenAI's, asking for the pages it read", () => {
    const search = { type: "web_search_20250305", name: "web_search", max_uses: 8 };
    const { request } = toResponsesRequest(
      body({ tools: [search], tool_choice: { type: "tool", name: "web_search" }, thinking: { type: "disabled" }, messages: [{ role: "user", content: "Perform a web search for the query: node lts" }] }),
      opts()
    );
    assert.deepEqual(request.tools, [{ type: "web_search" }]);
    assert.deepEqual(request.tool_choice, { type: "web_search" });
    assert.deepEqual(request.include, ["reasoning.encrypted_content", "web_search_call.action.sources"]);
  });

  test("Anthropic's other server-side tools are left out", () => {
    const { request } = toResponsesRequest(body({ tools: [{ type: "code_execution_20250825", name: "code_execution" }] }), opts());
    assert.equal("tools" in request, false);
  });

  test("tool choice maps across, and so does turning off parallel calls", () => {
    const pick = (tool_choice) => toResponsesRequest(body({ tools, tool_choice }), opts()).request;
    assert.equal(pick({ type: "auto" }).tool_choice, "auto");
    assert.equal(pick({ type: "any" }).tool_choice, "required");
    assert.equal(pick({ type: "none" }).tool_choice, "none");
    assert.deepEqual(pick({ type: "tool", name: "Bash" }).tool_choice, { type: "function", name: "Bash" });
    assert.equal(pick({ type: "auto", disable_parallel_tool_use: true }).parallel_tool_calls, false);
    assert.equal("parallel_tool_calls" in pick({ type: "auto" }), false);
  });

  test("no tools, no tool fields", () => {
    const { request } = toResponsesRequest(body({ tool_choice: { type: "auto" } }), opts());
    assert.equal("tools" in request, false);
    assert.equal("tool_choice" in request, false);
  });

  test("a structured-output request becomes a JSON schema text format", () => {
    const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false };
    const { request } = toResponsesRequest(body({ thinking: { type: "disabled" }, output_config: { effort: "high", format: { type: "json_schema", schema } } }), opts());
    assert.deepEqual(request.text, { format: { type: "json_schema", name: "output", schema, strict: false } });
  });
});

describe("the answer", () => {
  const usage = { input_tokens: 9000, input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 1000 }, output_tokens: 120 };

  test("a text answer becomes message_start, one text block and message_stop", () => {
    const { t, types, emitted } = run([
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } },
      { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Hel" },
      { type: "response.metadata", metadata: {} },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "lo" },
      { type: "response.output_text.done", output_index: 0, content_index: 0, text: "Hello" },
      { type: "response.content_part.done", output_index: 0, content_index: 0 },
      { type: "response.output_item.done", output_index: 0, item: { type: "message" } },
      { type: "response.completed", response: { id: "resp_1", output: [], usage } },
    ]);
    assert.deepEqual(types, ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    assert.equal(emitted[0].data.message.model, "gpt-6.1-sol");
    assert.deepEqual(t.message.content, [{ type: "text", text: "Hello" }]);
    assert.equal(t.message.stop_reason, "end_turn");
    assert.deepEqual(emitted[5].data.usage, { input_tokens: 4000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 120 });
  });

  test("reasoning becomes a thinking block whose signature carries the encrypted reasoning", () => {
    const { t, emitted } = run([
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_9", summary: [] } },
      { type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 0 },
      { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "First." },
      { type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 1 },
      { type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 1, delta: "Second." },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_9", encrypted_content: "BLOB" } },
      { type: "response.completed", response: { usage } },
    ]);
    assert.deepEqual(t.message.content, [{ type: "thinking", thinking: "First.\n\nSecond.", signature: `${REASONING_MARK}rs_9:BLOB` }]);
    assert.equal(emitted[1].data.content_block.type, "thinking");
    // And it round-trips: what comes back is what the next request sends.
    const next = toResponsesRequest(body({ messages: [{ role: "user", content: "q" }, { role: "assistant", content: [...t.message.content, { type: "text", text: "a" }] }] }), opts());
    assert.equal(next.request.input[1].encrypted_content, "BLOB");
  });

  test("a function call becomes a tool_use block under its original name, and the turn stops for it", () => {
    const names = { original: (n) => (n === "short_abc" ? "a.long.name" : n) };
    const { t, emitted } = run(
      [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "short_abc", arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"command":' },
        { type: "response.function_call_arguments.delta", output_index: 0, delta: '"ls"}' },
        { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"command":"ls"}' },
        { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "short_abc", arguments: '{"command":"ls"}' } },
        { type: "response.completed", response: { usage } },
      ],
      { names }
    );
    assert.deepEqual(t.message.content, [{ type: "tool_use", id: "call_1", name: "a.long.name", input: { command: "ls" } }]);
    assert.equal(t.message.stop_reason, "tool_use");
    const deltas = emitted.filter((e) => e.event === "content_block_delta").map((e) => e.data.delta.partial_json);
    assert.deepEqual(deltas, ['{"command":', '"ls"}'], "the arguments stream as they arrive, once");
  });

  test("arguments that only arrive with the finished call are still sent", () => {
    const { t } = run([
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_2", name: "Read", arguments: '{"file_path":"/x"}' } },
      { type: "response.completed", response: { usage } },
    ]);
    assert.deepEqual(t.message.content, [{ type: "tool_use", id: "call_2", name: "Read", input: { file_path: "/x" } }]);
  });

  test("a call with no arguments gets an empty object", () => {
    const { t } = run([
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_3", name: "Now", arguments: "" } },
      { type: "response.completed", response: { usage } },
    ]);
    assert.deepEqual(t.message.content[0].input, {});
  });

  test("a search OpenAI ran becomes Anthropic's search blocks, its pages listed once each", () => {
    const { t, emitted } = run([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "web_search_call",
          id: "ws_abc",
          action: {
            type: "search",
            query: "node lts",
            sources: [
              { type: "url", url: "https://nodejs.org/en/download" },
              { type: "url", url: "https://nodejs.org/en/download" },
              { type: "url", url: "https://nodejs.org/en/about/previous-releases", title: "Releases" },
            ],
          },
        },
      },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "v24 is LTS." },
      { type: "response.completed", response: { usage } },
    ]);
    assert.deepEqual(t.message.content, [
      { type: "server_tool_use", id: "srvtoolu_abc", name: "web_search", input: { query: "node lts" } },
      {
        type: "web_search_tool_result",
        tool_use_id: "srvtoolu_abc",
        content: [
          { type: "web_search_result", url: "https://nodejs.org/en/download", title: "https://nodejs.org/en/download", encrypted_content: "", page_age: null },
          { type: "web_search_result", url: "https://nodejs.org/en/about/previous-releases", title: "Releases", encrypted_content: "", page_age: null },
        ],
      },
      { type: "text", text: "v24 is LTS." },
    ]);
    assert.equal(t.message.stop_reason, "end_turn", "a search runs on the server, so the turn does not stop for it");
    assert.equal(emitted.find((e) => e.data.content_block && e.data.content_block.type === "web_search_tool_result").data.content_block.content.length, 2);
  });

  test("an answer cut short by its token limit stops as max_tokens", () => {
    const { t } = run([
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "partial" },
      { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, usage } },
    ]);
    assert.equal(t.message.stop_reason, "max_tokens");
    assert.deepEqual(t.message.content, [{ type: "text", text: "partial" }]);
  });

  test("a failure mid-stream becomes an error event", () => {
    const { types, emitted, t } = run([
      { type: "response.created", response: {} },
      { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } },
    ]);
    assert.deepEqual(types, ["message_start", "error"]);
    assert.equal(emitted[1].data.error.type, "rate_limit_error");
    assert.match(emitted[1].data.error.message, /chatgpt\.com\/settings\/usage/);
    assert.ok(t.done && t.error);
  });

  test("nothing is handled after the end", () => {
    const { types } = run([
      { type: "response.completed", response: { usage } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "late" },
    ]);
    assert.deepEqual(types, ["message_start", "message_delta", "message_stop"]);
  });

  test("usage with no details is plain input and output", () => {
    assert.deepEqual(toUsage({ input_tokens: 10, output_tokens: 2 }), { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 });
    assert.deepEqual(toUsage(undefined), { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 });
  });
});

describe("errors", () => {
  const err = (status, code, message = "m", param = null) => toAnthropicError(status, JSON.stringify({ error: { code, message, param } }));

  test("provider cache reporting and reasoning are kept separate from client token accounting", () => {
    const missing = run([{ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 2 } } }]).t;
    assert.equal(missing.usageDetails.cached_tokens_reported, false);
    assert.equal(missing.usageDetails.cache_write_tokens_reported, false);
    assert.equal(missing.usageDetails.reasoning_tokens, undefined);
    const reported = run([{ type: "response.completed", response: { usage: {
      input_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 80, output_tokens_details: { reasoning_tokens: 70 },
    } } }]).t;
    assert.deepEqual(reported.usageDetails, { cached_tokens_reported: true, cache_write_tokens_reported: true, reasoning_tokens: 70 });
    assert.equal(reported.message.usage.output_tokens, 80, "reasoning is already included in total output");
    assert.equal("reasoning_tokens" in reported.message.usage, false, "diagnostics do not change the Anthropic usage schema");
  });

  test("the plan's usage limit: 429, not retried, and where to manage it", () => {
    const e = err(429, "subscription_sharing_usage_limit_exceeded");
    assert.equal(e.status, 429);
    assert.equal(e.error.type, "rate_limit_error");
    assert.equal(e.retry, false);
    assert.match(e.error.message, /https:\/\/chatgpt\.com\/settings\/usage/);
  });

  test("not eligible: 403, not retried", () => {
    const e = err(403, "subscription_sharing_user_not_eligible");
    assert.deepEqual([e.status, e.error.type, e.retry], [403, "permission_error", false]);
  });

  test("usage could not be checked: retried, as overloaded", () => {
    const e = err(503, "subscription_sharing_usage_unavailable");
    assert.deepEqual([e.status, e.error.type, e.retry], [529, "overloaded_error", true]);
  });

  test("an unsupported capability names the field", () => {
    const e = err(400, "subscription_sharing_unsupported_capability", "nope", "prompt_cache_key");
    assert.equal(e.status, 400);
    assert.equal(e.param, "prompt_cache_key");
    assert.match(e.error.message, /prompt_cache_key/);
  });

  test("a context overflow reads the way Claude Code compacts on", () => {
    const e = err(400, "context_length_exceeded", "Your input exceeds the context window");
    assert.match(e.error.message, /^prompt is too long/);
  });

  test("a rejected sign-in never comes back as 401, which Claude Code would blame on its own login", () => {
    const e = toAnthropicError(401, JSON.stringify({ error: { code: "invalid_api_key", message: "bad" } }));
    assert.equal(e.status, 403);
    assert.match(e.error.message, /ccc gpt login/);
    assert.equal(err(401, "subscription_sharing_invalid_user").status, 403);
  });

  test("server errors are retried; other client errors are not", () => {
    assert.deepEqual([err(500, "server_error").status, err(500, "server_error").retry], [529, true]);
    assert.deepEqual([err(502, "").error.type, err(502, "").retry], ["overloaded_error", true]);
    assert.equal(err(404, "model_not_found").status, 404);
    assert.equal(err(422, "x").retry, false);
  });

  test("a {detail} body and a body that is not JSON both read sensibly", () => {
    assert.match(toAnthropicError(403, JSON.stringify({ detail: "region blocked" })).error.message, /region blocked/);
    assert.match(toAnthropicError(502, "<html>bad gateway</html>").error.message, /bad gateway/);
  });
});

test("token counts are estimated from the size of the request", () => {
  const n = estimateTokens({ system: "x".repeat(400), messages: [], tools: [] });
  assert.ok(n > 90 && n < 130, `got ${n}`);
});

describe("Claude Code's own small requests", () => {
  const usage = { input_tokens: 10, output_tokens: 3 };

  // Anthropic sends no thinking blocks to a request that asked for none, and
  // auto mode's safety check reads the first block as its verdict.
  test("with thinking off, reasoning is left out of the answer", () => {
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
      { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "hm" },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "E" } },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "<block>no</block>" },
      { type: "response.completed", response: { usage } },
    ];
    const emitted = [];
    const t = new StreamTranslator({ model: "gpt-x", emit: (e, d) => emitted.push(d), thinking: false });
    t.start();
    for (const e of events) t.handle(e);
    assert.deepEqual(t.message.content, [{ type: "text", text: "<block>no</block>" }]);
    assert.equal(translate.wantsThinking({ thinking: { type: "disabled" } }), false);
    assert.equal(translate.wantsThinking({}), false);
    assert.equal(translate.wantsThinking({ thinking: { type: "adaptive" } }), true);
  });

  // OpenAI has no stop sequences; the translator ends the text where
  // Anthropic would, even when the sequence straddles two deltas.
  test("a stop sequence ends the answer just before it", () => {
    const emitted = [];
    const t = new StreamTranslator({ model: "gpt-x", emit: (e, d) => emitted.push({ e, d }), stops: ["</block>"] });
    t.start();
    for (const delta of ["<block>ye", "s</bl", "ock>\n<reason>never sent</reason>"]) t.handle({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta });
    t.handle({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "more" });
    assert.deepEqual(t.message.content, [{ type: "text", text: "<block>yes" }]);
    assert.equal(t.message.stop_reason, "stop_sequence");
    assert.equal(t.message.stop_sequence, "</block>");
    const delta = emitted.find((x) => x.e === "message_delta").d.delta;
    assert.deepEqual(delta, { stop_reason: "stop_sequence", stop_sequence: "</block>" });
    assert.ok(t.done);
  });

  test("without stop sequences text passes untouched", () => {
    const t = new StreamTranslator({ model: "gpt-x" });
    t.start();
    t.handle({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "a</block>b" });
    t.handle({ type: "response.completed", response: { usage } });
    assert.equal(t.message.content[0].text, "a</block>b");
  });
});

test("text held back as a possible stop sequence is sent when it turns out not to be one", () => {
  const t = new StreamTranslator({ model: "gpt-x", stops: ["</block>"] });
  t.start();
  t.handle({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "a </bl" });
  t.handle({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ue sky" });
  t.handle({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: " </" });
  t.handle({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } });
  assert.equal(t.message.content[0].text, "a </blue sky </");
  assert.equal(t.message.stop_reason, "end_turn");
});
