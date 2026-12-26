import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HcConnection } from "../../../../packages/hc/connection.ts";
import { ConversationUnavailable } from "../common/conversation-shared.ts";
import { agyCatalogRows, agyDatabasePath, forgetAgyState } from "./agy.ts";
import { agyVisit, resolveAgyStore } from "./agy-store.ts";
import * as machine from "./machine-agy.ts";
import { MachineAgys, type MachineAgy } from "./machine-agy.ts";

const SESSION = "11111111-2222-4333-8444-555555555555";
const NEXT = "99999999-2222-4333-8444-555555555555";
const line = (step_index: number, content: string) => JSON.stringify({ step_index, type: "USER_INPUT", status: "DONE", content }) + "\n";

/** The machine, played by this PC: `machine.exec` runs the real script here, on a process that really holds the lock. */
describe.skipIf(process.platform !== "linux")("Antigravity's conversation on another machine of herdr-core", () => {
  let dir: string, there: string, agys: MachineAgys, pid: number | undefined, sent: number[], holders: Bun.Subprocess[];
  const hc = { call: async (method: string, params: Record<string, unknown>) => {
    if (method === "terminal.get") return { foreground: pid === undefined ? null : { pid } };
    const proc = Bun.spawn(params["argv"] as string[], { env: { PATH: process.env["PATH"], ...(params["env"] as Record<string, string>) }, stdout: "pipe", stderr: "ignore" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
    sent.push(stdout.byteLength);
    return { code, timed_out: false, truncated: false, stdout: Buffer.from(stdout).toString("base64") };
  } } as unknown as Pick<HcConnection, "call">;
  const lock = (session: string) => join(there, "presence", `${session}.lock`);
  const ledger = (session: string) => join(there, "brain", session, ".system_generated", "logs", "transcript_full.jsonl");
  /** A process that holds these conversations' locks (`shared`: has them open without owning them), once it does. */
  const hold = async (sessions: string[], shared = false) => {
    for (const session of sessions) writeFileSync(lock(session), "");
    const proc = Bun.spawn(["python3", "-I", "-c", `import fcntl, sys
held = [open(path) for path in sys.argv[2:]]
if sys.argv[1] == "own":
    for file in held: fcntl.flock(file, fcntl.LOCK_EX)
print("held", flush=True)
sys.stdin.read()`, shared ? "shared" : "own", ...sessions.map(lock)], { stdin: "pipe", stdout: "pipe" });
    holders.push(proc);
    await proc.stdout.getReader().read();
    pid = proc.pid;
  };
  const steps = (session: string, rows: number[][], wal = false) => {
    const db = new Database(join(there, "conversations", `${session}.db`));
    if (wal) db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB)");
    for (const [idx, status, type] of rows) db.run("INSERT INTO steps VALUES (?, ?, ?, ?)", [idx!, type!, status!, "private"]);
    return db;
  };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "ovis-machine-agy-")));
    there = join(dir, "there");
    for (const folder of ["presence", "conversations", ...[SESSION, NEXT].map((session) => join("brain", session, ".system_generated", "logs"))]) mkdirSync(join(there, folder), { recursive: true });
    mkdirSync(join(dir, "here"));
    agys = new MachineAgys(join(dir, "here"));
    pid = undefined;
    sent = [];
    holders = [];
  });
  afterEach(() => {
    for (const holder of holders) holder.kill();
    forgetAgyState();
    rmSync(dir, { recursive: true, force: true });
  });

  it("copies the ledger of the conversation the process holds locked, then only what was written since", async () => {
    await hold([SESSION]);
    writeFileSync(ledger(SESSION), line(0, "a".repeat(50_000)));
    steps(SESSION, [[0, 3, 14]]).close();
    const agy = (await agys.read(hc, "t1"))!;
    expect(agy).toMatchObject({ pid, session: SESSION, unclear: false, steps: [[0, 3, 14]] });
    const path = agys.ledgerPath(SESSION);
    expect(readFileSync(path).equals(readFileSync(ledger(SESSION)))).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const inode = statSync(path).ino;
    appendFileSync(ledger(SESSION), line(1, "é"));
    await agys.read(hc, "t1");
    expect(readFileSync(path).equals(readFileSync(ledger(SESSION)))).toBe(true);
    expect(statSync(path).ino).toBe(inode);
    expect(sent[1]).toBeLessThan(2500);
  });

  it("brings the steps Chat's reader asks for, from a database Agy still writes, and none of what they hold", async () => {
    await hold([SESSION]);
    writeFileSync(ledger(SESSION), line(0, "one"));
    const db = steps(SESSION, [[0, 3, 14], [1, 6, 15]], true);
    const files = () => ["", "-wal", "-shm"].map((end) => existsSync(join(there, "conversations", `${SESSION}.db${end}`)));
    expect(files()).toEqual([true, true, true]);
    await agys.read(hc, "t1");
    const path = agys.ledgerPath(SESSION);
    expect(agyCatalogRows(path)).toEqual({ indices: [0, 1], stopped: 1 });
    expect(readFileSync(agyDatabasePath(path)).includes("private")).toBe(false);
    db.run("DELETE FROM steps WHERE idx = 1");
    await agys.read(hc, "t1");
    expect(agyCatalogRows(path)).toEqual({ indices: [0], stopped: null });
    db.close();
  });

  it("makes no file beside a database that has none", async () => {
    await hold([SESSION]);
    steps(SESSION, [], true).close();
    expect(await agys.look(hc, "t1")).toMatchObject({ session: SESSION, ledger: null, steps: [] });
    expect(["-wal", "-shm"].filter((end) => existsSync(join(there, "conversations", `${SESSION}.db${end}`)))).toEqual([]);
  });

  it("names no conversation by a lock the process only has open, two of them, or one that was deleted", async () => {
    await hold([SESSION], true);
    expect(await agys.look(hc, "t1")).toMatchObject({ session: null, unclear: true });
    await hold([SESSION.replace("1", "2"), NEXT]);
    expect(await agys.look(hc, "t1")).toMatchObject({ session: null, unclear: true });
    await hold([NEXT.replace("9", "8")]);
    unlinkSync(lock(NEXT.replace("9", "8")));
    expect(await agys.look(hc, "t1")).toMatchObject({ session: null, unclear: true });
    await hold([]);
    expect(await agys.look(hc, "t1")).toMatchObject({ session: null, unclear: false });
  });

  it("starts the copy again where the ledger was replaced or rewritten", async () => {
    await hold([SESSION]);
    writeFileSync(ledger(SESSION), line(0, "one") + line(1, "two"));
    await agys.read(hc, "t1");
    writeFileSync(ledger(SESSION), line(0, "ONE") + line(1, "TWO") + line(2, "three"));
    await agys.read(hc, "t1");
    expect(readFileSync(agys.ledgerPath(SESSION)).equals(readFileSync(ledger(SESSION)))).toBe(true);
    unlinkSync(ledger(SESSION));
    await agys.read(hc, "t1");
    expect(existsSync(agys.ledgerPath(SESSION))).toBe(false);
  });

  it("reads no process that is gone, and leaves nothing behind once it is closed", async () => {
    expect(await agys.look(hc, "t1")).toBeNull();
    await hold([SESSION]);
    writeFileSync(ledger(SESSION), line(0, "one"));
    await agys.read(hc, "t1");
    await agys.clear(true);
    expect(existsSync(join(dir, "here", ".gemini"))).toBe(false);
    await expect(agys.read(hc, "t1")).rejects.toBeInstanceOf(ConversationUnavailable);
    pid = 2 ** 30;
    await expect(agys.look(hc, "t1")).rejects.toBeInstanceOf(ConversationUnavailable);
  });
});

it("keeps the visit of a conversation while its machine does not answer, and begins another with another", async () => {
  const names = ["OVIS_HC_MACHINE", "OVIS_HC_MACHINE_ID"] as const, before = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = "lab";
  let answer: Partial<MachineAgy> | Error = { session: SESSION };
  const look = spyOn(machine, "machineAgy").mockImplementation(async () => {
    if (answer instanceof Error) throw answer;
    return { pid: 7, started: "boot:1", session: null, unclear: false, ledger: "1:2", database: "1:3", args: ["agy"], steps: null, ...answer };
  });
  const path = spyOn(machine, "machineAgyLedger").mockImplementation((session) => `/none/brain/${session}/.system_generated/logs/transcript_full.jsonl`);
  try {
    const pane = { agent: "agy", pane_id: "machine-visit" };
    await resolveAgyStore(pane);
    const visit = agyVisit(pane.pane_id);
    expect(visit).toBeString();
    answer = new Error("no answer");
    await expect(resolveAgyStore(pane)).rejects.toThrow("no answer");
    expect(agyVisit(pane.pane_id)).toBe(visit!);
    answer = { session: SESSION };
    await resolveAgyStore(pane);
    expect(agyVisit(pane.pane_id)).toBe(visit!);
    answer = { session: NEXT };
    await resolveAgyStore(pane);
    expect(agyVisit(pane.pane_id)).not.toBe(visit!);
  } finally {
    look.mockRestore();
    path.mockRestore();
    names.forEach((name, at) => { if (before[at] === undefined) delete process.env[name]; else process.env[name] = before[at]; });
  }
});
