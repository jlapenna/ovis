import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HcConnection } from "../../../../packages/hc/connection.ts";
import { ConversationUnavailable } from "../common/conversation-shared.ts";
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
  let dir: string, there: string, shown: string, sent: number[], codex: Bun.Subprocess, codexes: MachineCodexes;
  const hc = { call: async (method: string, params: Record<string, unknown>) => {
    if (method === "terminal.get") return { foreground: { pid: codex.pid } };
    const proc = Bun.spawn(params["argv"] as string[], { env: { PATH: process.env["PATH"], HOME: "/nowhere", ...(params["env"] as Record<string, string>) }, stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
    sent.push(stdout.byteLength);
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

  it("copies the rollout it goes on from with it, and none once it is closed", async () => {
    write(OLD, BREAD);
    utimesSync(file(OLD), 1, 1);
    write(A, LAMPS, { history_base: { thread_id: OLD, end_ordinal_exclusive: 3, end_byte_offset: 10 } });
    shown = screen(LAMPS, A);
    const look = (await codexes.look(hc, "t1"))!, path = await codexes.copy(hc, look, look.rollout!);
    expect(existsSync(path.replace(A, OLD))).toBe(true);
    await codexes.clear(true);
    expect(existsSync(codexes.codexHome)).toBe(false);
    await expect(codexes.copy(hc, look, look.rollout!)).rejects.toBeInstanceOf(ConversationUnavailable);
  });
});
