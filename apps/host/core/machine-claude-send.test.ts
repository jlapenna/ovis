import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { OVIS_CLAUDE_SOURCE, sessionBinding } from "../../../packages/protocol/live-session.ts";
import type { ClientMessage } from "../../../packages/protocol/protocol.ts";
import type { PaneInfo } from "../../../packages/protocol/runtime-api.ts";
import { claudeGeneration, claudeSeen } from "../agents/claude/claude-generation.ts";
import { machineClaudePane } from "../agents/claude/claude-selection.ts";
import * as machine from "../agents/claude/machine-transcript.ts";
import { agyVisit } from "../agents/agy/agy-store.ts";
import * as machineCodex from "../agents/codex/machine-codex.ts";
import * as machineAgy from "../agents/agy/machine-agy.ts";
import { agyBinding, agySelection } from "../panes/agy-selection.ts";
import * as herdr from "../herdr/client.ts";
import { HerdrError } from "../herdr/client.ts";
import { inputController, ovisWriter } from "../terminal/input-ledger.ts";
import { sendToMachineAgent } from "./machine-claude-send.ts";

const pane = { pane_id: "t1", terminal_id: "term-t1", agent: "claude", agent_status: "idle", agent_session: null } as unknown as PaneInfo;
const names = ["OVIS_HC_MACHINE", "OVIS_HC_MACHINE_ID"] as const;
const before = names.map((name) => process.env[name]);
const RULE = "─".repeat(60);
const box = (row: string) => ["● Done", "", RULE, `❯ ${row}`, RULE, "  ? for shortcuts"].join("\n");
/** Claude Code 2.1.358's `/model`, which hc calls idle, and the foot of its `/resume`. */
const MENUS = [["▔".repeat(60), "  Select model", "  Your pick is the default for new sessions. For other models, use --model.", "", "    1.  Default (recommended)  Opus 5.6 · For complex work and everyday tasks",
  "    2.  Opus 5.6               For complex work and everyday tasks", "  ❯ 3.  Haiku 5.5 ✔            Fastest for quick answers", "    ▸   More models", "",
  "  ◐ Medium effort (default) ←/→ to adjust", "", "  ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel"].join("\n"),
["    Reply with exactly A", "    35 minutes ago · HEAD · 608KB", "", "  ↑/↓ to navigate · space to preview · enter to resume · esc to close"].join("\n")];
let session: string, screen: string, typed: string[], unsure: number, afterwards: () => void, restore: (() => void)[];

beforeEach(() => {
  process.env["OVIS_HC_MACHINE"] = "lab";
  process.env["OVIS_HC_MACHINE_ID"] = "id";
  session = "one";
  screen = box("");
  typed = [];
  unsure = 0;
  afterwards = () => {};
  const look = spyOn(machine, "machineClaude").mockImplementation(async () => ({ pid: 7, session }));
  const get = spyOn(herdr, "paneGet").mockImplementation(async () => pane as never);
  // as the ledger does: the confirmation, then the guard, then the write
  const prompt = spyOn(inputController, "promptAgent").mockImplementation(async (_writer, _pane, text, guard, confirm) => {
    if ((confirm && !await confirm()) || (guard && !guard())) throw new HerdrError("cancelled", "refused");
    typed.push(text);
    afterwards();
  });
  const read = spyOn(herdr, "paneRead").mockImplementation(async () => ({ text: screen }) as never);
  restore = [look, get, prompt, read].map((spy) => () => spy.mockRestore());
});
afterEach(() => {
  for (const undo of restore) undo();
  names.forEach((name, at) => { if (before[at] === undefined) delete process.env[name]; else process.env[name] = before[at]; });
});

const send = (more: { text?: string; [name: string]: unknown } = {}, mayType = () => {}, arrived?: string) => sendToMachineAgent(
  { type: "submit", id: 1, pane_id: "t1", text: "hello", payload: "hello", ...more } as Extract<ClientMessage, { type: "submit" }>, more.text ?? "hello",
  { writer: () => ovisWriter("composer"), lifetime: () => "life", lease: () => mayType, arrived: { claude: arrived, agy: undefined, codex: undefined }, uncertain: () => { unsure++; } }).catch((error: { code?: string }) => error.code);
const target = async () => sessionBinding(await machineClaudePane(pane), "life")!;

it("sends one message through hc to the conversation it was written for", async () => {
  const bound = await target();
  expect(claudeSeen("t1")?.value).toBe("one");
  expect(JSON.parse(JSON.parse(JSON.parse(bound)[2])[2])[2]).toBe(OVIS_CLAUDE_SOURCE);
  expect(await send({ expected_target: bound })).toBe(true);
  expect(await send({ pending_target: bound, delivery: "queue" })).toBe(true);
  expect(typed).toEqual(["hello", "hello"]);
});

it("types nothing once the terminal shows another conversation, or the sender may no longer type", async () => {
  const bound = await target();
  session = "two";
  expect(await send({ expected_target: bound })).toBe("pending_target_changed");
  expect(await send({ expected_target: await target() }, () => { throw new HerdrError("read_only", "no"); })).toBe("read_only");
  expect(typed).toEqual([]);
});

it("types nothing where the conversation changes while the screen is read", async () => {
  const bound = await target();
  const read = spyOn(herdr, "paneRead").mockImplementation(async () => { await Bun.sleep(1); session = "two"; return { text: screen } as never; });
  restore.push(() => read.mockRestore());
  expect(await send({ expected_target: bound })).toBe("pending_target_changed");
  expect(typed).toEqual([]);
});

it("types nothing where the machine does not say which conversation is open", async () => {
  const bound = await target();
  const look = spyOn(machine, "machineClaude").mockImplementation(async () => { throw new Error("no answer"); });
  restore.push(() => look.mockRestore());
  expect(await send({ expected_target: bound })).toBe("agent_not_ready");
  expect(typed).toEqual([]);
});

it("types nothing for a queue request that names another agent than the one there now", async () => {
  const bound = await target();
  expect([await send({ expected_target: bound, delivery: "queue", queue_agent: "codex" }), typed.length]).toEqual(["pending_target_changed", 0]);
  expect([await send({ expected_target: bound, delivery: "queue", queue_agent: "claude" }), typed.length]).toEqual([true, 1]);
});

it("says that a message cannot be held there", async () => {
  expect(await send({ delivery: "hold" })).toBe("agent_not_ready");
  expect(typed).toEqual([]);
});

it("leaves every other message, and every Claude of this PC, to the path it had", async () => {
  for (const more of [{ typed: true }, { resend_id: "copy" }, { clear_draft: "old" }, { withheld: "send" }, { send_anyway: true }]) expect(await send(more)).toBe(false);
  delete process.env["OVIS_HC_MACHINE_ID"];
  expect(await send()).toBe(false);
  expect(typed).toEqual([]);
});

it("types nothing into a menu, a draft or a screen it cannot read", async () => {
  const bound = await target();
  for (screen of MENUS) expect(await send({ expected_target: bound })).toBe("agent_not_ready");
  screen = box("half a thought");
  expect(await send({ expected_target: bound })).toBe("input_draft");
  const read = spyOn(herdr, "paneRead").mockImplementation(async () => { throw new Error("no answer"); });
  restore.push(() => read.mockRestore());
  expect(await send({ expected_target: bound })).toBe("agent_not_ready");
  expect([typed, unsure]).toEqual([[], 0]);
});

it("takes Claude's own grey suggestion for an empty box", async () => {
  screen = box("\u001b[7mT\u001b[27m\u001b[2mry \"write a test\"\u001b[22m");
  expect(await send({ expected_target: await target() })).toBe(true);
});

it("is unsure of a message whose answer was lost, or that the terminal took in another conversation", async () => {
  const bound = await target();
  afterwards = () => { throw new HerdrError("timeout", "hc did not answer"); };
  expect(await send({ expected_target: bound })).toBe("submit_changed");
  afterwards = () => { session = "two"; };
  expect(await send({ expected_target: bound })).toBe("submit_changed");
  expect([typed.length, unsure]).toEqual([2, 2]);
});

it("is sure that nothing was typed where the machine refused it, not where the core here dropped a send it handed over", async () => {
  const bound = await target();
  afterwards = () => { throw new HerdrError("agent_blocked", "a dialog", true); };
  expect(await send({ expected_target: bound })).toBe("agent_blocked");
  expect(unsure).toBe(0);
  afterwards = () => { throw new HerdrError("input_draft", "held", true); };
  expect(await send({ expected_target: bound })).toBe("submit_changed");
  expect(unsure).toBe(1);
});

it("lets a command change the conversation, and keeps none for later", async () => {
  const bound = await target();
  afterwards = () => { session = "two"; };
  expect(await send({ expected_target: bound, text: "/clear" })).toBe(true);
  session = "one";
  const again = await target();
  expect(await send({ expected_target: again, text: "/exit" })).toBe(true);
  pane.agent_status = "working";
  restore.push(() => { pane.agent_status = "idle"; });
  expect(await send({ pending_target: await target(), text: "/clear", delivery: "queue" })).toBe("agent_not_ready");
  expect(typed).toEqual(["/clear", "/exit"]);
});

it("holds a message that names no conversation to the one known when it came", async () => {
  expect(await send()).toBe("pending_target_changed");
  await target();
  const arrived = claudeGeneration("t1");
  expect(await send({}, undefined, arrived)).toBe(true);
  session = "two";
  expect(await send({}, undefined, arrived)).toBe("pending_target_changed");
  expect(typed).toEqual(["hello"]);
});

it("closes a trailing backslash and a file mention, which would keep Enter from sending", async () => {
  const bound = await target();
  await send({ expected_target: bound, text: "C:\\dir\\" });
  await send({ expected_target: bound, text: "see @src/a.ts" });
  expect(typed).toEqual(["C:\\dir\\ ", "see @src/a.ts "]);
});

it("is unsure of a message hc held, as a menu opened there meanwhile may have taken it", async () => {
  const bound = await target(), now = spyOn(performance, "now");
  restore.push(() => now.mockRestore());
  now.mockReturnValue(1_000);
  afterwards = () => { now.mockReturnValue(4_000); };
  expect(await send({ expected_target: bound })).toBe("submit_changed");
  expect(unsure).toBe(1);
});

it("looks for a changed conversation after any command but those that change it", async () => {
  const bound = await target();
  afterwards = () => { session = "two"; };
  expect(await send({ expected_target: bound, text: "/deploy prod" })).toBe("submit_changed");
  expect(unsure).toBe(1);
});

it("says that nothing was typed where the call never left this PC", async () => {
  const bound = await target();
  afterwards = () => { throw new HerdrError("cancelled", "gave up"); };
  expect(await send({ expected_target: bound })).toBe("agent_not_ready");
  expect(unsure).toBe(0);
});

describe("to an Antigravity", () => {
  const agy = { ...pane, agent: "agy", pane_id: "a1", terminal_id: "term-a1" } as PaneInfo, RULED = "─".repeat(60);
  const SESSIONS = ["11111111-2222-4333-8444-555555555555", "99999999-2222-4333-8444-555555555555"] as const;
  let shown: string | null, ledger: string | null;
  beforeEach(() => {
    shown = SESSIONS[0];
    ledger = "1:2";
    screen = ["  Done.", RULED, ">", RULED].join("\n");
    const spies = [
      spyOn(herdr, "paneGet").mockImplementation(async () => agy as never),
      spyOn(machineAgy, "machineAgy").mockImplementation(async () => ({ pid: 7, started: "boot:1", session: shown, unclear: false, ledger, database: "1:3", args: ["agy"], steps: [] })),
      spyOn(machineAgy, "machineAgyLedger").mockImplementation((id) => `/none/brain/${id}/.system_generated/logs/transcript_full.jsonl`),
    ];
    restore.unshift(...spies.map((spy) => () => spy.mockRestore()));
  });
  const say = (more: Record<string, unknown> = {}, arrived = agyVisit("a1")) => sendToMachineAgent(
    { type: "submit", id: 1, pane_id: "a1", text: "hello", payload: "hello", ...more } as Extract<ClientMessage, { type: "submit" }>, "hello",
    { writer: () => ovisWriter("composer"), lifetime: () => "life", lease: () => () => {}, arrived: { claude: undefined, agy: arrived, codex: undefined }, uncertain: () => { unsure++; } }).catch((error: { code?: string }) => error.code);

  it("goes to the conversation Chat showed, by its visit or by a target", async () => {
    const bound = agyBinding(agy, await agySelection("a1"), "life")!;
    expect([await say(), await say({ expected_target: bound }), typed.length]).toEqual([true, true, 2]);
    const arrived = agyVisit("a1");
    shown = SESSIONS[1];
    expect([await say({}, arrived), await say({ expected_target: bound }), typed.length]).toEqual(["pending_target_changed", "pending_target_changed", 2]);
  });

  it("begins the conversation of an Agy that has none, and is unsure where another one took the message", async () => {
    shown = null;
    await agySelection("a1");
    afterwards = () => { shown = SESSIONS[0]; ledger = null; };
    expect([await say(), unsure]).toEqual([true, 0]);
    ledger = "1:2";
    afterwards = () => { shown = SESSIONS[1]; };
    expect([await say(), unsure, typed.length]).toEqual(["submit_changed", 1, 2]);
  });

  it("begins a cold unused Agy not yet visited here, while refusing an unnamed cold send to an existing conversation", async () => {
    let paneId = "a-cold-existing";
    spyOn(herdr, "paneGet").mockImplementation(async () => ({ ...agy, pane_id: paneId, terminal_id: `term-${paneId}` }) as never);
    const cold = (more: Record<string, unknown> = {}) => sendToMachineAgent(
      { type: "submit", id: 1, pane_id: paneId, text: "hello", payload: "hello", ...more } as Extract<ClientMessage, { type: "submit" }>, "hello",
      { writer: () => ovisWriter("composer"), lifetime: () => "life", lease: () => () => {}, arrived: { claude: undefined, agy: undefined, codex: undefined }, uncertain: () => { unsure++; } }).catch((error: { code?: string }) => error.code);
    expect(agyVisit(paneId)).toBeUndefined();
    expect([await cold(), typed.length]).toEqual(["pending_target_changed", 0]);

    paneId = "a-cold-unused";
    shown = null;
    expect(agyVisit(paneId)).toBeUndefined();
    afterwards = () => { shown = SESSIONS[0]; ledger = null; };
    expect([await cold(), unsure, typed.length]).toEqual([true, 0, 1]);

    paneId = "a-cold-target";
    shown = SESSIONS[0];
    ledger = "1:2";
    const bound = agyBinding({ ...agy, pane_id: paneId, terminal_id: `term-${paneId}` }, await agySelection(paneId), "life")!;
    afterwards = () => { shown = SESSIONS[1]; };
    expect([await cold({ expected_target: bound }), unsure, typed.length]).toEqual(["submit_changed", 1, 2]);
  });

  it("types nothing over a draft, under a menu, or where the machine does not answer", async () => {
    await agySelection("a1");
    screen = ["  Done.", RULED, "> half", RULED].join("\n");
    expect(await say()).toBe("input_draft");
    screen = "Keyboard: ↑/↓ Navigate  enter Select  esc Go Back";
    expect(await say()).toBe("agent_not_ready");
    screen = ["  Done.", RULED, ">", RULED].join("\n");
    spyOn(machineAgy, "machineAgy").mockImplementation(async () => { throw new Error("no answer"); });
    expect([await say(), typed.length]).toEqual(["agent_not_ready", 0]);
  });
});

describe("to a Codex", () => {
  const codex = { ...pane, agent: "codex", pane_id: "c1", terminal_id: "term-c1" } as PaneInfo;
  const composer = (row: string) => ["• Done", "", `› ${row}`, "", "  GPT-6.1 Sol high · Context 98% left", "  ? for shortcuts"].join("\n");
  const EMPTY = composer("\u001b[2mAsk Codex to do anything\u001b[22m");
  const shows = (thread: string | null, process = "7:1", fresh = false) => ({ process, thread, fresh, unsaid: fresh, queued: false, now: 1, rollout: null });
  const target = (thread: string, process?: string) => sessionBinding({ ...codex, agent_session: machineCodex.machineCodexSession(shows(thread, process)) }, "life")!;
  let now: ReturnType<typeof shows> | null | Error, seen: machineCodex.MachineCodexShown | undefined;
  beforeEach(() => {
    now = shows("A");
    screen = EMPTY;
    const spies = [
      spyOn(herdr, "paneGet").mockImplementation(async () => codex as never),
      spyOn(machineCodex, "machineCodexNow").mockImplementation(async () => { if (now instanceof Error) throw now; seen = now ?? undefined; return now; }),
      spyOn(machineCodex, "machineCodexSeen").mockImplementation(() => seen),
    ];
    restore.unshift(...spies.map((spy) => () => spy.mockRestore()));
  });
  const say = (more: Record<string, unknown>, arrived: machineCodex.MachineCodexShown | undefined, text = "hello") => sendToMachineAgent(
    { type: "submit", id: 1, pane_id: "c1", text, payload: text, ...more } as Extract<ClientMessage, { type: "submit" }>, text,
    { writer: () => ovisWriter("composer"), lifetime: () => "life", lease: () => () => {}, arrived: { claude: undefined, agy: undefined, codex: arrived }, uncertain: () => { unsure++; } }).catch((error: { code?: string }) => error.code);

  it("goes to the conversation the page named, whatever a look here has seen since", async () => {
    expect([await say({ expected_target: target("A") }, shows("A")), await say({ pending_target: target("A"), delivery: "queue" }, shows("B"))]).toEqual([true, true]);
    now = shows("B");
    expect(await say({ expected_target: target("A") }, shows("B"))).toBe("pending_target_changed");
    now = shows("A", "8:1");
    expect(await say({ expected_target: target("A") }, shows("A", "8:1"))).toBe("pending_target_changed");
    now = shows(null);
    expect(await say({ expected_target: target("A") }, shows("A"))).toBe("agent_not_ready");
    now = new Error("no answer");
    expect(await say({ expected_target: target("A") }, shows("A"))).toBe("agent_not_ready");
    expect(typed).toEqual(["hello", "hello"]);
  });

  it("goes without a name only where none is told, a command too", async () => {
    // the page showed no conversation, and one was opened there since
    expect([await say({}, shows("A")), await say({}, shows(null)), await say({}, undefined)]).toEqual(["agent_not_ready", "agent_not_ready", "agent_not_ready"]);
    now = shows(null);
    expect(await say({}, shows(null))).toBe(true);
    now = shows("A");
    expect([await say({ expected_target: target("A") }, shows("B"), "/compact"), await say({}, shows("A"), "/compact")]).toEqual([true, "agent_not_ready"]);
    expect(typed).toEqual(["hello", "/compact"]);
  });

  it("goes without a name to a new one, which is named here before the page hears of it", async () => {
    for (const arrived of [undefined, shows(null), shows("A")]) {
      for (const thread of [null, "A"]) {
        now = shows(thread, "7:1", true);
        afterwards = () => { now = shows("A"); };
        expect([await say({}, arrived), unsure]).toEqual([true, 0]);
      }
    }
    // begun by somebody else as this was typed, in another Codex or another conversation
    for (const [at, after] of [shows("A", "8:1"), shows("B")].entries()) {
      now = shows("A", "7:1", true);
      afterwards = () => { now = after; };
      expect([await say({}, shows("A")), unsure]).toEqual(["submit_changed", at + 1]);
    }
    // another one than the page named, new or not
    now = shows("B", "7:1", true);
    expect(await say({ expected_target: target("A") }, shows("A"))).toBe("pending_target_changed");
  });

  it("is sure of a slow message once Codex wrote it down where it was typed, and of no other slow one", async () => {
    const clock = spyOn(performance, "now"), recorded = spyOn(machineCodex, "machineCodexRecorded");
    restore.unshift(() => clock.mockRestore(), () => recorded.mockRestore());
    const slowly = (before: ReturnType<typeof shows>, proved: boolean) => {
      let time = 0;
      clock.mockImplementation(() => time);
      recorded.mockImplementation(async () => proved);
      now = before;
      afterwards = () => { time = 2_000; now = shows("A"); };
    };
    slowly(shows(null, "7:1", true), true);
    expect([await say({}, undefined), unsure]).toEqual([true, 0]);
    slowly(shows("A", "7:1", true), false);
    expect([await say({ expected_target: target("A") }, shows("A")), unsure]).toEqual(["submit_changed", 1]);
    expect(recorded.mock.calls.map(([, , was]) => was.thread)).toEqual([null, "A"]);
    slowly(shows("A"), true);
    expect([await say({ expected_target: target("A") }, shows("A")), unsure]).toEqual([true, 1]);
    // one that waits there could be the same
    slowly({ ...shows("A"), queued: true }, true);
    expect([await say({ expected_target: target("A") }, shows("A")), unsure]).toEqual(["submit_changed", 2]);
    // neither named nor new: nothing would tell which it was
    slowly(shows(null), true);
    expect([await say({}, shows(null)), unsure]).toEqual(["submit_changed", 3]);
  });

  it("types nothing over a draft or into a list of Codex's own", async () => {
    screen = composer("half a thought");
    expect(await say({ expected_target: target("A") }, shows("A"))).toBe("input_draft");
    screen = ["  Select Model", "", "› 1. GPT-6.1 Sol   Strongest", "  2. GPT-6 Luna    Fast", "", "  enter select · esc back"].join("\n");
    now = shows(null);
    expect(await say({ expected_target: target("A") }, shows("A"))).toBe("agent_not_ready");
    expect(typed).toEqual([]);
  });

  it("is sure of a message whose answer hides the conversation or recorded it, and unsure where another took it or nothing is said", async () => {
    afterwards = () => { now = shows(null); };
    expect(await say({ expected_target: target("A") }, shows("A"))).toBe(true);
    now = shows(null);
    afterwards = () => { now = shows("A"); };
    expect([await say({}, shows(null)), unsure]).toEqual([true, 0]);
    for (const [at, after] of [shows("B"), new Error("no answer"), null].entries()) {
      now = shows("A");
      afterwards = () => { now = after; };
      expect([await say({ expected_target: target("A") }, shows("A")), unsure]).toEqual(["submit_changed", at + 1]);
    }
  });
});
