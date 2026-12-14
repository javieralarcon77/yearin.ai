// End-to-end: fake agent histories in a temp HOME, then the real collector over them.
import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "yearin.ai-test-"));
process.env.YEARIN_AI_HOME = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
delete process.env.XDG_DATA_HOME;

const put = (p: string, content: string | object) => {
  const f = join(HOME, p);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, typeof content === "string" ? content : JSON.stringify(content));
};
const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const T = (s: string) => new Date(s).toISOString();
const ms = (s: string) => new Date(s).getTime();

let stats: any;
let data: any;

beforeAll(async () => {
  // Claude Code: one message split over two lines (thinking + tool_use) must count once
  const usage = { input_tokens: 10, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300 };
  const base = { sessionId: "s1", cwd: join(HOME, "code", "app"), isSidechain: false };
  put(
    ".claude/projects/-code-app/s1.jsonl",
    jsonl([
      { ...base, type: "user", timestamp: T("2026-03-02T23:30:00"), message: { role: "user", content: "please fix the login bug, gracias" } },
      { ...base, type: "assistant", requestId: "r1", timestamp: T("2026-03-02T23:30:05"), message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "…" }], usage } },
      { ...base, type: "assistant", requestId: "r1", timestamp: T("2026-03-02T23:30:06"), message: { id: "m1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", name: "Edit", input: { file_path: "/x/a.ts", old_string: "a\nb", new_string: "a\nc\nd" } }], usage } },
      { ...base, type: "user", timestamp: T("2026-03-02T23:30:07"), message: { role: "user", content: [{ tool_use_id: "t1", type: "tool_result", content: "ok" }] } },
      { ...base, type: "assistant", requestId: "r2", timestamp: T("2026-03-02T23:31:00"), message: { id: "m2", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "You're absolutely right, my bad." }, { type: "tool_use", name: "Bash", input: { command: "git status && bun test | head" } }], usage } },
      { ...base, type: "user", timestamp: T("2026-03-02T23:32:00"), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
      { ...base, type: "user", timestamp: T("2026-03-02T23:33:00"), message: { role: "user", content: "<command-name>/clear</command-name>\n<command-message>clear</command-message>" } },
      { ...base, type: "user", timestamp: T("2025-12-31T10:00:00"), message: { role: "user", content: "last year, ignored" } },
    ]),
  );
  // history.jsonl: a prompt from a pruned session counts, one from s1 does not (already in transcripts)
  put(
    ".claude/history.jsonl",
    jsonl([
      { display: "old prompt from a pruned session", timestamp: ms("2026-01-15T09:00:00"), project: join(HOME, "code", "old"), sessionId: "gone" },
      { display: "please fix the login bug, gracias", timestamp: ms("2026-03-02T23:30:00"), project: join(HOME, "code", "app"), sessionId: "s1" },
    ]),
  );

  // Codex: repeated token_count totals count once; user_message events are the prompts
  const tc = (total: number, last: object) => ({ type: "event_msg", timestamp: T("2026-04-10T10:00:10"), payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: last } } });
  put(
    ".codex/sessions/2026/04/10/rollout-2026-04-10T10-00-00-0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee.jsonl",
    jsonl([
      { type: "session_meta", timestamp: T("2026-04-10T10:00:00"), payload: { id: "c1", cwd: join(HOME, "code", "api") } },
      { type: "turn_context", timestamp: T("2026-04-10T10:00:00"), payload: { model: "gpt-5.5" } },
      { type: "event_msg", timestamp: T("2026-04-10T10:00:01"), payload: { type: "user_message", message: "why does this fail? thanks" } },
      { type: "response_item", timestamp: T("2026-04-10T10:00:02"), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
      tc(1100, { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 }),
      tc(1100, { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 }),
      { type: "response_item", timestamp: T("2026-04-10T10:00:12"), payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"] }) } },
      { type: "response_item", timestamp: T("2026-04-10T10:00:13"), payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: src/x.py\n@@\n-a\n+b\n+c\n*** End Patch" } },
    ]),
  );

  // Gemini CLI chat recording
  put(".gemini/tmp/abc123/chats/session-2026-05-01.json", {
    sessionId: "g1",
    messages: [
      { type: "user", timestamp: T("2026-05-01T08:00:00"), content: "por favor revisa esto" },
      { type: "gemini", timestamp: T("2026-05-01T08:00:05"), content: "Done", model: "gemini-3-pro", tokens: { input: 500, output: 50, cached: 200, thoughts: 20, tool: 0, total: 570 }, toolCalls: [{ name: "read_file", args: { absolute_path: "/x/y.go" } }] },
    ],
  });

  // OpenCode legacy JSON storage
  put(".local/share/opencode/storage/session/p1/ses1.json", { id: "ses1", directory: join(HOME, "code", "web"), time: { created: ms("2026-06-01T12:00:00"), updated: ms("2026-06-01T12:05:00") }, summary: { additions: 7, deletions: 2 } });
  put(".local/share/opencode/storage/message/ses1/msg1.json", { id: "msg1", sessionID: "ses1", role: "user", time: { created: ms("2026-06-01T12:00:00") } });
  put(".local/share/opencode/storage/message/ses1/msg2.json", { id: "msg2", sessionID: "ses1", role: "assistant", modelID: "claude-sonnet-4-6", time: { created: ms("2026-06-01T12:00:03") }, cost: 0.5, tokens: { input: 100, output: 40, reasoning: 0, cache: { read: 1000, write: 0 } } });
  put(".local/share/opencode/storage/part/msg1/p1.json", { type: "text", text: "add dark mode" });
  put(".local/share/opencode/storage/part/msg2/p2.json", { type: "tool", tool: "edit", state: { input: { filePath: "/x/app.css", oldString: "a", newString: "b" } } });

  // Copilot CLI
  put(
    ".copilot/session-state/cp1/events.jsonl",
    jsonl([
      { type: "session.start", timestamp: T("2026-07-01T09:00:00"), data: { sessionId: "cp1", context: { cwd: join(HOME, "code", "cli") } } },
      { type: "user.message", timestamp: T("2026-07-01T09:00:01"), data: { content: "list open PRs" } },
      { type: "tool.execution_start", timestamp: T("2026-07-01T09:00:02"), data: { toolName: "bash", arguments: { command: "gh pr list" } } },
      { type: "session.shutdown", timestamp: T("2026-07-01T09:01:00"), data: { modelMetrics: { "gpt-5.5": { requests: { count: 3 }, usage: { inputTokens: 900, outputTokens: 60, cacheReadTokens: 400, cacheWriteTokens: 0 } } }, codeChanges: { linesAdded: 3, linesRemoved: 1 } } },
    ]),
  );

  // Kimi Code wire protocol: subagent totals must not be double counted
  put(
    ".kimi-code/sessions/wd_game_0123456789ab/session_k1/agents/main/wire.jsonl",
    jsonl([
      { type: "turn.prompt", input: [{ type: "text", text: "make it faster" }], origin: { kind: "user" }, time: ms("2026-08-01T10:00:00") },
      { type: "usage.record", model: "kimi-code/k3", usage: { inputOther: 100, output: 10, inputCacheRead: 50, inputCacheCreation: 0 }, usageScope: "turn", time: ms("2026-08-01T10:00:05") },
      { type: "subagent.completed", usage: { inputOther: 999999, output: 999999 }, time: ms("2026-08-01T10:00:06") },
      { type: "context.append_loop_event", event: { type: "tool.call", name: "Bash", args: { command: "cargo build" } }, time: ms("2026-08-01T10:00:07") },
    ]),
  );

  // Kiro CLI v2 sessions: credits only, so activity without tokens; sub-executions are not prompts
  put(".kiro/sessions/abc123/sess_k2/session.json", { id: "k2", workspacePaths: [join(HOME, "code", "kiro")], modelId: "claude-sonnet-5.5" });
  put(
    ".kiro/sessions/abc123/sess_k2/messages.jsonl",
    jsonl([
      { timestamp: T("2026-10-01T10:00:00"), payload: { type: "user", content: "fix the login form" } },
      { timestamp: T("2026-10-01T10:00:02"), payload: { type: "tool_call", toolName: "execute_bash", args: { command: "make build" } } },
      { timestamp: T("2026-10-01T10:00:03"), payload: { type: "tool_call", toolName: "str_replace", args: { path: "/x/login.tsx", oldStr: "a", newStr: "b\nc" } } },
      { timestamp: T("2026-10-01T10:00:04"), payload: { type: "usage_summary", promptTurnSummaries: [{ unit: "credit", usage: 2.5 }] } },
    ]),
  );
  put(".kiro/sessions/abc123/sess_k2/sub-executions/11111111-1111-1111-1111-111111111111.jsonl", jsonl([{ timestamp: T("2026-10-01T10:00:05"), payload: { type: "user", content: "subagent task" } }]));
  // Kiro CLI v1 sessions
  put(".kiro/sessions/cli/22222222-2222-2222-2222-222222222222.json", { session_id: "22222222-2222-2222-2222-222222222222", cwd: join(HOME, "code", "kiro") });
  put(
    ".kiro/sessions/cli/22222222-2222-2222-2222-222222222222.jsonl",
    jsonl([
      { version: "v1", kind: "Prompt", data: { content: [{ kind: "text", data: "write the readme" }], meta: { timestamp: ms("2026-10-02T09:00:00") / 1000 } } },
      { version: "v1", kind: "AssistantMessage", data: { content: [{ kind: "toolUse", data: { name: "write", input: { command: "create", path: "/x/README.md", content: "# hi" } } }] } },
    ]),
  );

  // Cline (CLI task store)
  put(".cline/data/tasks/1754000000000/ui_messages.json", [
    { ts: ms("2026-09-01T10:00:00"), type: "say", say: "task", text: "build a todo app" },
    { ts: ms("2026-09-01T10:00:02"), type: "say", say: "api_req_started", text: JSON.stringify({ tokensIn: 300, tokensOut: 30, cacheReads: 0, cacheWrites: 0, cost: 0.01 }) },
  ]);

  // Antigravity CLI transcript
  put(
    ".gemini/antigravity-cli/brain/conv-ag1/.system_generated/logs/transcript.jsonl",
    jsonl([
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: T("2026-09-15T14:00:00"), content: "please optimize this app" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: T("2026-09-15T14:00:05"),
        model: "gemini-4-neon-medium",
        input_tokens: 400,
        cache_read_tokens: 1200,
        output_tokens: 80,
        tool_calls: [{ name: "edit_file", args: { Path: "/x/main.ts", Target: "a", Replacement: "b\nc" } }],
      },
    ]),
  );

  // Junie CLI session
  put(
    ".junie/sessions/junie-s1/events.jsonl",
    jsonl([
      { type: "user_message", timestamp: T("2026-09-20T11:00:00"), content: "refactor parser" },
      { type: "tool_call", timestamp: T("2026-09-20T11:00:02"), name: "read_file", args: { path: "/x/a.kt" } },
      { type: "assistant", timestamp: T("2026-09-20T11:00:05"), model: "claude-sonnet-4-6", content: "Done", usage: { input_tokens: 250, output_tokens: 50, cache_read_input_tokens: 100 } },
    ]),
  );

  // Grok CLI session
  put(".grok/sessions/%2FUsers%2Fdev%2Fapp/grok-s1/summary.json", { model: "grok-4", createdAt: T("2026-09-25T16:00:00") });
  put(".grok/sessions/%2FUsers%2Fdev%2Fapp/grok-s1/signals.json", { inputTokens: 600, outputTokens: 90, cachedTokens: 200 });
  put(
    ".grok/sessions/%2FUsers%2Fdev%2Fapp/grok-s1/updates.jsonl",
    jsonl([
      { role: "user", timestamp: T("2026-09-25T16:00:01"), content: "add tests" },
      { type: "tool_call", timestamp: T("2026-09-25T16:00:03"), name: "shell", arguments: { command: "bun test" } },
    ]),
  );

  const { collect, AGENT_NAMES } = await import("../src/cli/collect.ts");
  const { buildStats } = await import("../src/cli/stats.ts");
  const r = await collect(new Date(2026, 0, 1).getTime(), new Date(2027, 0, 1).getTime(), null);
  data = r.data;
  stats = buildStats(r.data, 2026, AGENT_NAMES, r.info.ms);
});

test("yearin.ai keeps the previous install id for --forget but asks again before sharing", async () => {
  const { API, prefs, savePrefs } = await import("../src/cli/share.ts");
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(HOME, ".config");
  try {
    expect(prefs()).toEqual({});
    put(".config/vibed/prefs.json", { id: "original", share: true });
    expect(prefs()).toEqual({ id: "original" });
    put(".config/vibeyear/prefs.json", { id: "recent", share: true });
    expect(prefs()).toEqual({ id: "recent" });
    put(".config/yearin.ai/prefs.json", { id: "recent", share: true, origin: "https://different.test" });
    expect(prefs()).toEqual({ id: "recent" });
    savePrefs({ id: "recent" });
    expect(prefs()).toEqual({ id: "recent", origin: API });
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  }
});

test("claude: dedupes streamed lines, reads prompts, tools, interrupts, slash commands and history", () => {
  const a = data.agents.claude;
  expect(a.usage.output).toBe(400); // m1 once + m2
  expect(a.usage.cacheRead).toBe(10000);
  expect(a.prompts).toBe(2); // transcript prompt + pruned-session prompt from history.jsonl
  expect(data.words.interrupts).toBe(1);
  expect(data.words.absolutelyRight).toBe(1);
  expect(data.slash["/clear"]).toBe(1);
  expect(data.tools.Edit).toBe(5); // Claude Edit + Codex apply_patch + OpenCode edit + Antigravity edit_file + Kiro str_replace
  expect(data.commands.git).toBe(1);
  expect(data.commands.bun).toBe(2); // Claude + Grok
  expect(data.languages.TypeScript).toBe(3); // Claude + Antigravity + Kiro
  expect(a.cost).toBeGreaterThan(0);
});

test("codex: token totals counted once, injected context ignored, patches counted", () => {
  const a = data.agents.codex;
  expect(a.usage.input).toBe(200);
  expect(a.usage.cacheRead).toBe(800);
  expect(a.usage.output).toBe(100);
  expect(a.prompts).toBe(1);
  expect(data.languages.Python).toBe(1);
  expect(data.commands.npm).toBe(1);
});

test("kiro cli activity is read from both session formats, without tokens", () => {
  expect(data.agents.kiro.prompts).toBe(2);
  expect(data.agents.kiro.toolCalls).toBe(3);
  expect(data.agents.kiro.usage).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  expect(data.sessions["kiro:k2"]).toMatchObject({ prompts: 1 });
  expect(data.sessions["kiro:22222222-2222-2222-2222-222222222222"]).toMatchObject({ prompts: 1 });
  expect(data.projects["~/code/kiro"]?.agents.kiro).toBe(2);
});

test("gemini, opencode, copilot, kimi, cline, antigravity, junie and grok are read", () => {
  expect(data.agents.gemini.usage).toMatchObject({ input: 300, cacheRead: 200, output: 70 });
  expect(data.agents.gemini.prompts).toBe(1);
  expect(data.agents.opencode.usage).toMatchObject({ input: 100, output: 40, cacheRead: 1000 });
  expect(data.agents.opencode.cost).toBeCloseTo(0.5);
  expect(data.agents.opencode.prompts).toBe(1);
  expect(data.agents.copilot.usage).toMatchObject({ input: 500, cacheRead: 400, output: 60 });
  expect(data.agents.copilot.messages).toBe(3);
  expect(data.agents.kimi.usage).toMatchObject({ input: 100, output: 10, cacheRead: 50 });
  expect(data.agents.kimi.prompts).toBe(1);
  expect(data.agents.cline.usage.input).toBe(300);
  expect(data.agents.cline.prompts).toBe(1);
  expect(data.agents.antigravity.usage).toMatchObject({ input: 400, output: 80, cacheRead: 1200 });
  expect(data.agents.antigravity.prompts).toBe(1);
  expect(data.agents.junie.usage).toMatchObject({ input: 250, output: 50, cacheRead: 100 });
  expect(data.agents.junie.prompts).toBe(1);
  expect(data.agents.grok.usage).toMatchObject({ input: 600, output: 90, cacheRead: 200 });
  expect(data.agents.grok.prompts).toBe(1);
});

test("stats: words, hours, projects and archetype", () => {
  expect(stats.totals.prompts).toBe(13);
  expect(stats.words.please).toBeGreaterThanOrEqual(3);
  expect(stats.words.thanks).toBeGreaterThanOrEqual(2);
  expect(stats.words.why).toBe(1);
  expect(stats.hours[23]).toBe(1);
  expect(stats.projects.map((p: any) => p.name)).toContain("app");
  expect(stats.agents.length).toBe(11);
  expect(stats.archetype.id).toBe("polite"); // 5 of 13 prompts say please or thanks
  expect(stats.totals.linesAdded).toBeGreaterThan(0);
  // nothing from 2025 leaks in
  expect(stats.days.every((d: any) => d.date.startsWith("2026"))).toBe(true);
});

test("Claude's proportional cache estimates stay publishable and preserve the daily total", async () => {
  const { claude } = await import("../src/cli/providers/claude.ts");
  const { Collector, emptyData, totalTokens } = await import("../src/cli/collector.ts");
  const { buildStats } = await import("../src/cli/stats.ts");
  const { publicSnapshot } = await import("../src/shared/recap.ts");
  put(".claude/stats-cache.json", {
    dailyModelTokens: [{ date: "2026-01-11", tokensByModel: { model: 24001 } }],
    modelUsage: { model: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 9, cacheCreationInputTokens: 5 } },
  });
  const c = new Collector(ms("2026-01-01"), ms("2027-01-01"));
  await claude.post!(c, emptyData());
  const d = c.finish();
  expect(Object.values(d.agents.claude.usage).every(Number.isSafeInteger)).toBe(true);
  expect(totalTokens(d.agents.claude.usage)).toBe(24001);
  const snapshot = publicSnapshot(buildStats(d, 2026, { claude: "Claude Code" }, 0));
  expect(snapshot?.totals.tokens).toBe(24001);
});
