import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HcConnection } from "../../../../packages/hc/connection.ts";
import { ConversationUnavailable } from "../common/conversation-shared.ts";
import { codexHistorySegments } from "./codex.ts";
import { codexStatusThread, MachineCodexes } from "./machine-codex.ts";

const A = "01a2b3eb-f8df-7942-89ab-015297c23281", B = "01a2b3ed-0307-7fd1-b8c2-c17088d11456", OLD = "01a20000-0307-7fd1-b8c2-c17088d11456";
const LAMPS = "The harbour lamps were lit one by one while seven quiet fishermen folded their nets beside the old stone pier.";
const BREAD = "Bake the loaf for forty minutes, turn it once, then leave it under a clean cloth until the crust stops crackling.";
const foot = (thread?: string) => ["", "› Ask Codex to do anything", "", `  ${thread ? `${thread} · ` : ""}GPT-6.1 Sol high · Context 98% left`, "  ← for agents · ? for shortcuts"];
const screen = (answer: string, thread?: string) => ["  >_ OpenAI Codex (v0.180.0)", "", "› Go on", "", `• ${answer}`, "", ...foot(thread)].join("\n");

it("reads the thread Codex's status line names, and none from what was said or typed", () => {
  expect(codexStatusThread(screen(LAMPS, A))).toBe(A);
  expect(codexStatusThread(screen(LAMPS))).toBeNull();
  expect(codexStatusThread(screen(`${A} · is the thread`))).toBeNull();
  expect(codexStatusThread([`  ${A} · GPT-6.1 Sol`, "  8. GPT-6 Luna", "  enter select · esc back"].join("\n"))).toBeNull();
});

/** The machine, played by this PC: `machine.exec` runs the real scripts here, on a process that really runs. */
describe.skipIf(process.platform !== "linux")("Codex's conversation on another machine of herdr-core", () => {
  let dir: string, there: string, shown: string, sent: number[], slow: Promise<void> | null, codex: Bun.Subprocess, codexes: MachineCodexes;
  const hc = { call: async (method: string, params: Record<string, unknown>) => {
    if (method === "terminal.get") return { foreground: { pid: codex.pid } };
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

  it("is otherwise the only one whose answers the screen shows", async () => {
    write(A, LAMPS);
    write(B, BREAD);
    shown = screen(LAMPS);
    expect((await codexes.look(hc, "t1"))!.thread).toBe(A);
    shown = screen("Something neither of them ever said, which is long enough to be told from any other answer there is.");
    expect((await codexes.look(hc, "t1"))!.thread).toBeNull();
    write(B, LAMPS);
    shown = screen(LAMPS);
    expect((await codexes.look(hc, "t1"))!.thread).toBeNull();
  });

  it("takes no subagent's rollout for it", async () => {
    write(A, LAMPS, { parent_thread_id: B });
    shown = screen(LAMPS);
    expect((await codexes.look(hc, "t1"))!.rollout).toBeNull();
  });

  it("sends the end of a rollout once, and copies it here, then only what was written since", async () => {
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

  it("finds the conversation behind any number of its subagents' newer rollouts, and sends no more than one answer holds", async () => {
    write(A, LAMPS);
    utimesSync(file(A), new Date(), new Date(Date.now() - 5000));
    const id = (at: number) => `01a2b3f0-0307-7fd1-b8c2-${String(at).padStart(12, "0")}`;
    for (let at = 0; at < 20; at++) write(id(at), BREAD, { source: { subagent: "review" }, parent_thread_id: A });
    shown = screen(LAMPS);
    expect((await codexes.look(hc, "t1"))!.thread).toBe(A);
    for (let at = 20; at < 50; at++) {
      write(id(at), "x".repeat(300_000), { base_instructions: "y".repeat(200_000) });
      utimesSync(file(id(at)), new Date(), new Date(Date.now() - at * 1000));
    }
    sent = [];
    expect((await codexes.look(hc, "t2"))!.thread).toBeNull();
    expect(sent[0]).toBeLessThan(6_100_000);
    // what did not fit came with the second
    expect((await codexes.look(hc, "t2"))!.thread).toBe(A);
  });

  it("asks the machine nothing for a roster whose screen tells it, and leaves room for a message beside what runs for Chat", async () => {
    write(A, LAMPS);
    write(B, BREAD);
    shown = screen(LAMPS, A);
    const process = (await codexes.glance(hc, "t1"))!.process;
    sent = [];
    shown = screen(BREAD, B);
    expect([await codexes.glance(hc, "t1"), codexes.seen("t1")!.thread, sent.length]).toMatchObject([{ process, thread: B }, B, 0]);
    shown = screen(BREAD);
    expect([(await codexes.glance(hc, "t1"))!.thread, (await codexes.glance(hc, "t1"))!.thread, sent.length]).toEqual([B, B, 1]);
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

  it("tells a conversation with a step back by either of its files, as its newest", async () => {
    const segment = file(A).replace(".jsonl", `_${B}.jsonl`);
    write(A, LAMPS);
    renameSync(file(A), segment);
    write(A, BREAD);
    utimesSync(file(A), new Date(), new Date(Date.now() - 5000));
    for (const text of [LAMPS, BREAD]) {
      shown = screen(text);
      expect((await codexes.look(hc, "t1"))!.rollout!.path).toBe(segment);
    }
  });

  it("is not kept from it by an empty rollout, or by a tool that takes a source", async () => {
    write(A, LAMPS, { dynamic_tools: [{ input_schema: { properties: { source: { type: "string" } } } }] });
    writeFileSync(file(B), "");
    shown = screen(LAMPS);
    expect((await codexes.look(hc, "t1"))!.thread).toBe(A);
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

  it("is not crowded out by newer side chats", async () => {
    write(A, LAMPS);
    utimesSync(file(A), new Date(), new Date(Date.now() - 5000));
    for (let at = 0; at < 20; at++) write(`01a0c7a1-56d9-7e20-9f08-${String(at).padStart(12, "0")}`, BREAD, { thread_source: "tui_side_chat" });
    shown = screen(LAMPS);
    expect((await codexes.look(hc, "t1"))!.thread).toBe(A);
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
