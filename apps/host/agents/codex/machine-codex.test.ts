import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HcConnection } from "../../../../packages/hc/connection.ts";
import { ConversationUnavailable } from "../common/conversation-shared.ts";
import { codexHistorySegments } from "./codex.ts";
import { type Before, codexStatusThread, MachineCodexes } from "./machine-codex.ts";

const A = "01a2b3eb-f8df-7942-89ab-015297c23281", B = "01a2b3ed-0307-7fd1-b8c2-c17088d11456", OLD = "01a20000-0307-7fd1-b8c2-c17088d11456";
const LAMPS = "The harbour lamps were lit one by one while seven quiet fishermen folded their nets beside the old stone pier.";
const BREAD = "Bake the loaf for forty minutes, turn it once, then leave it under a clean cloth until the crust stops crackling.";
const foot = (thread?: string) => ["", "› Ask Codex to do anything", "", `  ${thread ? `${thread} · ` : ""}GPT-6.1 Sol high · Context 98% left`, "  ← for agents · ? for shortcuts"];
const screen = (answer: string, thread?: string) => ["  >_ OpenAI Codex (v0.180.0)", "", "› Go on", "", `• ${answer}`, "", ...foot(thread)].join("\n");

it("reads the thread Codex's status line names, and none from what was said or typed", () => {
  expect(codexStatusThread(screen(LAMPS, A))).toBe(A);
  expect(codexStatusThread(screen(LAMPS))).toBeNull();
  // `tui.status_line = ["thread-id"]`, and the same row in a draft
  const alone = (draft: string[], status: string[]) => ["• ok", "", "› Look at", ...draft, "", ...status, "  ← for agents · ? for shortcuts"].join("\n");
  expect(codexStatusThread(alone([], [`  ${A}`]))).toBe(A);
  expect(codexStatusThread(alone([`  ${B}`], [`  ${A}`]))).toBe(A);
  expect(codexStatusThread(alone([`  ${A}`], [`  ${A}`]))).toBe(A);
  expect(codexStatusThread(alone([`  ${B}`], []))).toBeNull();
  expect(codexStatusThread(`› Look at\n  ${B}`)).toBeNull();
  expect(codexStatusThread(screen(`${A} · is the thread`))).toBeNull();
  expect(codexStatusThread([`  ${A} · GPT-6.1 Sol`, "  8. GPT-6 Luna", "  enter select · esc back"].join("\n"))).toBeNull();
});

/** The machine, played by this PC: `machine.exec` runs the real scripts here, on a process that really runs. */
describe.skipIf(process.platform !== "linux")("Codex's conversation on another machine of herdr-core", () => {
  let dir: string, there: string, shown: string, front: boolean, sent: number[], slow: Promise<void> | null, codex: Bun.Subprocess, codexes: MachineCodexes;
  const hc = { call: async (method: string, params: Record<string, unknown>) => {
    if (method === "terminal.get") return { foreground: front ? { pid: codex.pid } : null };
    const proc = Bun.spawn(params["argv"] as string[], { env: { PATH: process.env["PATH"], HOME: "/nowhere", ...(params["env"] as Record<string, string>) }, stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
    sent.push(stdout.byteLength);
    if (slow) await slow;
    return { code, timed_out: false, truncated: false, stdout: Buffer.from(stdout).toString("base64") };
  } } as unknown as Pick<HcConnection, "call">;
  const file = (thread: string) => join(there, "sessions", "2026", "12", "26", `rollout-2026-12-26T11-29-32-${thread}.jsonl`);
  const answer = (text: string) => JSON.stringify({ timestamp: "2026-12-26T19:00:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }) + "\n";
  const asked = (text: string) => JSON.stringify({ timestamp: "2026-12-26T19:00:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }) + "\n";
  const write = (thread: string, text: string, meta: Record<string, unknown> = {}) => {
    mkdirSync(dirname(file(thread)), { recursive: true });
    writeFileSync(file(thread), JSON.stringify({ timestamp: "2026-12-26T19:00:00.000Z", type: "session_meta", payload: { id: thread, cwd: "/lab", source: "vscode", ...meta } }) + "\n" + asked("Go on") + answer(text));
  };
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "ovis-machine-codex-")));
    there = join(dir, "there");
    mkdirSync(join(there, "sessions"), { recursive: true });
    mkdirSync(join(dir, "here"));
    codex = Bun.spawn(["sleep", "300"], { env: { CODEX_HOME: there } });
    codexes = new MachineCodexes(join(dir, "here"), async () => shown);
    sent = [];
    slow = null;
    front = true;
  });
  afterEach(() => { codex.kill(); rmSync(dir, { recursive: true, force: true }); });

  it("is the one its status line names, also one written long before that Codex started, or not at all yet", async () => {
    write(A, LAMPS);
    write(OLD, BREAD);
    utimesSync(file(OLD), 1, 1);
    shown = screen("ok", OLD);
    expect(await codexes.look(hc, "t1")).toMatchObject({ thread: OLD, rollout: { path: file(OLD) } });
    shown = screen("ok", B);
    expect(await codexes.look(hc, "t1")).toMatchObject({ thread: B, rollout: null });
  });

  it("is told by nothing that was said, and by no subagent's rollout", async () => {
    write(A, LAMPS);
    shown = screen(LAMPS);
    expect(await codexes.look(hc, "t1")).toMatchObject({ thread: null, rollout: null, fresh: false });
    write(A, LAMPS, { parent_thread_id: B });
    shown = screen("ok", A);
    expect((await codexes.look(hc, "t1"))!.rollout).toBeNull();
  });

  it("is a new one until something is written", async () => {
    // Codex's own card can stand on it, with a list
    shown = ["  >_ OpenAI Codex (v0.180.0)", "     ~/p", "", "  Your 2026 Codex Recap", "› Watch now", "  Don’t ask again for 2026", "", "  ↑↓ choose · enter select · esc dismiss · type to continue", ...foot(A)].join("\n");
    expect(await codexes.look(hc, "t1")).toMatchObject({ thread: A, fresh: true });
    // and what Codex itself says as it starts
    shown = ["  >_ OpenAI Codex (v0.180.0)", "     ~/p", "", "• Starting MCP servers (0/2): docs", "", "• Model changed to gpt-6-luna high", ...foot(A)].join("\n");
    expect((await codexes.look(hc, "t1"))!.fresh).toBe(true);
    write(A, LAMPS);
    expect((await codexes.look(hc, "t1"))!.fresh).toBe(false);
  });

  it("is no new one where a rollout may be out of sight", async () => {
    const blank = () => ["  >_ OpenAI Codex (v0.180.0)", ...foot(A)].join("\n"), fresh = async () => (await codexes.look(hc, "t1"))!.fresh;
    shown = blank();
    expect(await fresh()).toBe(true);
    shown = screen(LAMPS, A);
    expect(await fresh()).toBe(false);
    shown = blank();
    mkdirSync(dirname(file(A)), { recursive: true });
    expect(await codexes.unwritten(hc, "t1")).toBe(`unwritten:codex:${A}`);
    writeFileSync(`${file(A)}.zst`, "");
    expect(await fresh()).toBe(false);
    // it was begun, though it cannot be read: Chat greets nobody there
    expect(await codexes.unwritten(hc, "t1")).toBeNull();
    rmSync(`${file(A)}.zst`);
    // the user's own home, not that of the shell which looks
    for (const [env, args, is] of [[{ HOME: dir }, [], false], [{ CODEX_HOME: there }, ["--remote", "ws://x"], false], [{ CODEX_HOME: there }, [], true]] as const) {
      codex.kill();
      mkdirSync(join(dir, ".codex", "sessions"), { recursive: true });
      writeFileSync(join(dir, ".codex", "sessions", `rollout-2026-12-26T11-29-32-${A}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: A, source: "vscode" } }) + "\n");
      codex = Bun.spawn(["sh", "-c", "read _", "codex", ...args], { env, stdin: "pipe" });
      expect(await fresh()).toBe(is);
    }
  });

  it("reads no rollout behind a link, which may lead outside the store, and takes none for a new one there", async () => {
    write(A, LAMPS);
    write(B, BREAD, { history_base: { thread_id: A } });
    const outside = join(dir, "outside");
    mkdirSync(outside);
    renameSync(file(A), join(outside, `rollout-2026-12-26T11-29-32-${A}.jsonl`));
    const blank = ["  >_ OpenAI Codex (v0.180.0)", ...foot(A)].join("\n");
    for (const [target, at] of [[outside, join(there, "sessions", "linked")], [join(outside, `rollout-2026-12-26T11-29-32-${A}.jsonl`), file(A)]] as const) {
      symlinkSync(target, at);
      shown = blank;
      expect(await codexes.look(hc, "t1")).toMatchObject({ thread: A, rollout: null, rollouts: [], fresh: false });
      shown = screen("ok", B);
      expect((await codexes.look(hc, "t1"))!.rollouts.map((one) => one.path)).toEqual([file(B)]);
      rmSync(at);
    }
    shown = blank;
    expect((await codexes.look(hc, "t1"))!.fresh).toBe(true);
  });

  it("tells whether Codex wrote a message down where it was typed: the only one since then, and the same", async () => {
    const sent = Date.parse("2026-12-26T19:00:00.000Z");
    const again = () => { codexes = new MachineCodexes(join(dir, "here"), async () => shown); };
    shown = screen("ok", A);
    const { process, now } = (await codexes.look(hc, "t1"))!;
    expect(Math.abs(Date.now() - now)).toBeLessThan(10_000);
    const recorded = (text: string, was: Partial<Before> = {}, within?: number) => codexes.recorded(hc, "t1", text, { process, thread: A, now: sent, rollout: null, ...was }, within);
    expect(await recorded("Go on", {}, 1)).toBe(false);
    const late = recorded("Go on\n");
    write(A, LAMPS);
    expect([await late, await recorded("Go on", { thread: null })]).toEqual([true, true]);
    // another text, conversation or Codex, and one of before the message
    expect([await recorded("Go  on"), await recorded("Go off"), await recorded("Go on", { thread: B }), await recorded("Go on", { process: "1:x" }), await recorded("Go on", { thread: null, now: sent + 1000 })]).toEqual([false, false, false, false, false]);
    write(A, LAMPS, { forked_from_id: B });
    again();
    expect(await recorded("Go on", { thread: null })).toBe(false);
    write(A, LAMPS);
    appendFileSync(file(A), asked("Go on"));
    again();
    expect(await recorded("Go on")).toBe(false);
    // the same again within that second, in a long conversation
    appendFileSync(file(A), answer("x".repeat(2_100_000)));
    const { rollout } = (await codexes.look(hc, "t1"))!;
    expect(await recorded("Go on", { rollout }, 1)).toBe(false);
    appendFileSync(file(A), asked("Go on"));
    expect([await recorded("Go on", { rollout }), await recorded("Go off", { rollout }), await recorded("Go on")]).toEqual([true, false, false]);
  });

  it("tells whether a message waits in Codex", async () => {
    write(A, LAMPS);
    shown = screen("ok", A);
    expect((await codexes.look(hc, "t1"))!.queued).toBe(false);
    shown = screen("ok\n\n• Queued follow-up inputs\n  ↳ Go on", A);
    expect((await codexes.look(hc, "t1"))!.queued).toBe(true);
  });

  it("takes a rollout for no other one whose inode it has now", async () => {
    write(A, LAMPS);
    shown = screen("ok", A);
    await codexes.look(hc, "t1");
    renameSync(file(A), file(B));
    writeFileSync(file(B), readFileSync(file(B), "utf8").replace(A, B));
    shown = screen("ok", B);
    expect((await codexes.look(hc, "t1"))!.rollout!.path).toBe(file(B));
  });

  it("asks again for a header that was still being written", async () => {
    mkdirSync(dirname(file(A)), { recursive: true });
    writeFileSync(file(A), "");
    shown = screen("ok", A);
    expect((await codexes.look(hc, "t1"))!.rollout).toBeNull();
    appendFileSync(file(A), JSON.stringify({ type: "session_meta", payload: { id: A, source: "vscode" } }) + "\n");
    expect((await codexes.look(hc, "t1"))!.rollout!.path).toBe(file(A));
  });

  it("sends a header once, and copies a rollout here, then only what was written since", async () => {
    write(A, LAMPS);
    appendFileSync(file(A), answer("é".repeat(40_000)) + answer(LAMPS));
    shown = screen(LAMPS, A);
    const first = (await codexes.look(hc, "t1"))!, path = await codexes.copy(hc, first, first.rollout!);
    expect(readFileSync(path).equals(readFileSync(file(A)))).toBe(true);
    expect(path.startsWith(codexes.codexHome)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    sent = [];
    await codexes.look(hc, "t1");
    expect(sent[0]).toBeLessThan(500);
    appendFileSync(file(A), answer(BREAD));
    const next = (await codexes.look(hc, "t1"))!, inode = statSync(path).ino;
    sent = [];
    expect(await codexes.copy(hc, next, next.rollout!)).toBe(path);
    expect([readFileSync(path).equals(readFileSync(file(A))), statSync(path).ino]).toEqual([true, inode]);
    expect(sent[0]).toBeLessThan(3000);
  });

  it("copies all it goes on from with it, over any number of steps, and shows the newest of a thread's rollouts", async () => {
    const segment = file(A).replace(".jsonl", `_${B}.jsonl`), base = (thread: string) => ({ history_base: { thread_id: thread, end_ordinal_exclusive: 3, end_byte_offset: 10 } });
    write("01a10000-0307-7fd1-b8c2-c17088d11456", BREAD);
    write(OLD, BREAD, base("01a10000-0307-7fd1-b8c2-c17088d11456"));
    write(A, LAMPS, base(OLD));
    renameSync(file(A), segment);
    write(A, BREAD, base(OLD));
    writeFileSync(segment, readFileSync(segment, "utf8").replace(OLD, A));
    for (const [at, path] of [file("01a10000-0307-7fd1-b8c2-c17088d11456"), file(OLD), file(A), segment].entries()) utimesSync(path, at + 1, at + 1);
    shown = screen("ok", A);
    const look = (await codexes.look(hc, "t1"))!, path = await codexes.copy(hc, look, look.rollout!);
    expect(look.rollout!.path).toBe(segment);
    expect(readdirSync(dirname(path)).sort()).toEqual(readdirSync(dirname(segment)).sort());
    expect(codexHistorySegments(path, codexes.codexHome)).toHaveLength(1);
  });

  it("asks the machine nothing for a roster whose screen tells it, and leaves room for a message beside what runs for Chat", async () => {
    write(A, LAMPS);
    write(B, BREAD);
    shown = screen(LAMPS, A);
    const process = (await codexes.glance(hc, "t1"))!.process;
    sent = [];
    shown = screen(BREAD, B);
    expect([await codexes.glance(hc, "t1"), codexes.seen("t1")!.thread, sent.length]).toMatchObject([{ process, thread: B }, B, 0]);
    let go = () => {};
    slow = new Promise((done) => { go = done; });
    sent = [];
    const reads = Array.from({ length: 9 }, (_, at) => codexes.look(hc, `r${at}`)), message = codexes.look(hc, "t1", true);
    while (sent.length < 5) await Bun.sleep(5);
    expect(sent).toHaveLength(5);
    go();
    expect((await message)!.thread).toBe(B);
    expect((await Promise.all(reads)).map((one) => one!.thread)).toEqual(Array(9).fill(B));
  });

  it("lets no look that waited for the machine take back what a later one saw", async () => {
    shown = screen(LAMPS, A);
    await codexes.glance(hc, "t1");
    let go = () => {};
    slow = new Promise((done) => { go = done; });
    sent = [];
    const old = codexes.look(hc, "t1");
    while (sent.length < 1) await Bun.sleep(5);
    shown = screen(BREAD, B);
    await codexes.glance(hc, "t1");
    go();
    expect([(await old)!.thread, codexes.seen("t1")!.thread]).toEqual([A, B]);
  });

  it("lets no look that waited for the machine bring back a Codex a later one saw gone", async () => {
    shown = screen(LAMPS, A);
    await codexes.glance(hc, "t1");
    let go = () => {};
    slow = new Promise((done) => { go = done; });
    sent = [];
    const old = codexes.look(hc, "t1");
    while (sent.length < 1) await Bun.sleep(5);
    front = false;
    expect(await codexes.look(hc, "t1")).toBeNull();
    go();
    expect([(await old)!.thread, codexes.seen("t1")]).toEqual([A, undefined]);
    front = true;
    slow = null;
    expect([(await codexes.glance(hc, "t1"))!.thread, codexes.seen("t1")!.thread]).toEqual([A, A]);
  });

  it("keeps the conversation's name for the roster under a menu, and not for a message", async () => {
    write(A, LAMPS);
    shown = screen("ok", A);
    await codexes.glance(hc, "t1");
    shown = ["  Select Model", "", "› 1. GPT-6.1 Sol   Strongest", "  2. GPT-6 Luna    Fast", "", "  enter select · esc back"].join("\n");
    expect([(await codexes.glance(hc, "t1"))!.thread, codexes.seen("t1")!.thread, (await codexes.look(hc, "t1", true))!.thread]).toEqual([A, A, null]);
    // nobody looked for a while: another conversation may have been opened there meanwhile
    const later = Date.now() + 60_000, clock = spyOn(Date, "now").mockImplementation(() => later);
    try { expect((await codexes.glance(hc, "t1"))!.thread).toBeNull(); } finally { clock.mockRestore(); }
    shown = screen("ok");
    expect((await codexes.glance(hc, "t1"))!.thread).toBeNull();
  });

  it("stops a copy under way, and leaves none, once it is closed", async () => {
    write(A, LAMPS);
    shown = screen(LAMPS, A);
    const look = (await codexes.look(hc, "t1"))!;
    let go = () => {};
    slow = new Promise((done) => { go = done; });
    const copy = codexes.copy(hc, look, look.rollout!).then(() => "copied", (error) => error);
    await codexes.clear(true);
    go();
    expect(await copy).toBeInstanceOf(ConversationUnavailable);
    expect(existsSync(codexes.codexHome)).toBe(false);
  });
});
