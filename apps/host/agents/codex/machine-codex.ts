import { realpathSync } from "node:fs";
import { appendFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type { HcConnection } from "../../../../packages/hc/connection.ts";
import { OVIS_CODEX_SOURCE } from "../../../../packages/protocol/live-session.ts";
import type { AgentSessionInfo, PaneInfo } from "../../../../packages/protocol/runtime-api.ts";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { codexBoxShown } from "../../dialogs/codex.ts";
import { findLastIndex } from "../../dialogs/shared.ts";
import { codexChatInFront, codexSidebarVisible } from "../../dialogs/codex-side-chat.ts";
import { coreConnection, hcMachine } from "../../herdr-core/runtime.ts";
import { paneRead } from "../../herdr/client.ts";
import { ConversationUnavailable } from "../common/conversation-shared.ts";
import { codexStartScreenUnused } from "../common/start-screen.ts";
import { parseCodexTranscript, record, UUID } from "./codex-transcript-parser.ts";
import { interactiveCodexRollout, ROLLOUT_NAME } from "./codex-rollout-paths.ts";

/**
 * The conversation of a Codex on another machine of the core, where nothing of Ovis runs: that machine's `/bin/sh` reads
 * its files through this PC's core (`machine.exec`), as its user. No process there tells it: the rollouts are held by the
 * app server every Codex of a home shares. So its status line tells it, where Codex is set to show the thread
 * (`thread-id` in `tui.status_line`). Where it does not, Chat shows the terminal's text: what was said there proves
 * nothing. Linux only, as the process is read from /proc.
 */
type Core = Pick<HcConnection, "call">;

/** The most one look sends, under hc's 8 MB for one call. */
const LOOK_BYTES = 6_000_000;
const CHUNK_BYTES = 6_000_000;
const OVERLAP_BYTES = 1024;
const LOOK_SECONDS = 10;
const READ_SECONDS = 20;
/** hc runs 16 at once on a machine, for everyone: what no message waits for takes no more of them than this. */
const BACKGROUND_EXECS = 4;
/** How long a message is looked for in the rollout, and in how much of it. */
const RECORDED_MS = 4_000;
const RECORDED_BYTES = 2_000_000;
/** The longest between two looks at a terminal for a menu in it to keep the conversation's name. */
const KEPT_MS = 10_000;

/**
 * `$1` Codex's pid, `$2` the thread its screen names (or `-`), `$3` the most bytes to send in all, then the rollouts known
 * already (device:inode:path). Prints, each NUL-terminated, the process's start, the time there in seconds, its
 * arguments, whether all rollouts of the thread were looked at (1 or 0), how many follow, and for each its path,
 * device:inode, size and header line: `=` for that of a known one, `!` for one that no longer fits, which the next look gets.
 * The rollouts are those of the named thread, newest first, then all that those go on from.
 */
const LOOK_SH = `p=$1 told=$2 left=$3; shift 3; known=$(printf '%s\\n' "$@")
born() { sed 's/.*) //' "/proc/$p/stat" | cut -d ' ' -f 20; }
start=$(born) && [ -n "$start" ] || exit 3
args=$(tr '\\000' '\\n' < "/proc/$p/cmdline") || exit 3
sure=1; vars=$(tr '\\000' '\\n' < "/proc/$p/environ") || sure=0
var() { printf '%s\\n' "$vars" | sed -n "s/^$1=//p" | head -n 1; }
home=$(var CODEX_HOME) user=$(var HOME)
case $home in "") home=\${user:-$HOME}/.codex ;; /*) ;; *) exit 4 ;; esac
store=$(cd -P "$home/sessions" 2>/dev/null && pwd) || { store=; [ ! -e "$home/sessions" ] || sure=0; }
now=$(date +%s) || exit 3
uuid='[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
head1() { head -n 1 "$1" | head -c 262144 | tr -d '\\000'; }
named() { find "$store" -type f -name "rollout-*-$1*.jsonl" -exec ls -t {} +; }
files= bases=
if [ -n "$store" ]; then
  if [ "$told" != - ]; then
    files=$(named "$told") || sure=0
    # Codex keeps an old one compressed until it writes to it again; one behind a link is not read, as it may be outside the store
    [ "$(find -L "$store" -type f -name "rollout-*-$told*.jsonl*" | grep -c .)" = "$(printf '%s\\n' "$files" | grep -c .)" ] || sure=0
  fi
  todo=$files depth=0
  while [ -n "$todo" ] && [ "$depth" -lt 32 ]; do
    ids=$(printf '%s\\n' "$todo" | while IFS= read -r f; do head1 "$f" | grep -Eo '"history_base":[{][^}]*' | grep -Eo "\\"thread_id\\":\\"$uuid" | cut -d '"' -f 4; done | sort -u)
    todo=$(printf '%s\\n' "$ids" | while read -r id; do [ -z "$id" ] || named "$id"; done | { had=$(printf '%s\\n%s' "$files" "$bases"); while IFS= read -r f; do printf '%s\\n' "$had" | grep -Fxq -- "$f" || printf '%s\\n' "$f"; done; })
    bases=$(printf '%s\\n%s' "$bases" "$todo") depth=$((depth + 1))
  done
fi
[ "$(born)" = "$start" ] || exit 3
printf '%s\\000%s\\000%s\\000%s\\000%s\\000' "$(cat /proc/sys/kernel/random/boot_id):$start" "$now" "$args" "$sure" "$(printf '%s\\n%s\\n' "$files" "$bases" | grep -c .)"
printf '%s\\n%s\\n' "$files" "$bases" | while IFS= read -r f; do
  [ -n "$f" ] || continue
  is=$(stat -c %d:%i:%s -- "$f") || is=0:0:0
  size=\${is##*:} is=\${is%:*}
  printf '%s\\000%s\\000%s\\000' "$f" "$is" "$size"
  if printf '%s\\n' "$known" | grep -Fxq -- "$is:$f"; then printf '=\\000'; continue; fi
  need=$(head1 "$f" | wc -c)
  if [ "$need" -gt "$left" ]; then printf '!\\000'; continue; fi
  left=$((left - need))
  head1 "$f"; printf '\\000'
done`;

/** `$1` a rollout, `$2` its device:inode, `$3` where to go on from, `$4` the most to send. Prints its size and the offset, each NUL-terminated, and the bytes. */
const READ_SH = `exec 3< "$1" || exit 4
[ "$(stat -L -c %d:%i /dev/fd/3)" = "$2" ] || exit 4
size=$(stat -L -c %s /dev/fd/3) from=$3
[ "$from" -le "$size" ] || from=0
printf '%s\\000%s\\000' "$size" "$from"
tail -c "+$((from + 1))" <&3 | head -c "$4"`;

interface Rollout { path: string; identity: string; size: number; header: string }
interface Copy { identity: string; length: number; end: Buffer }

/** `at`: its place among all looks, by when each began. */
interface Front { pid: number; screen: string; at: number }

export interface MachineCodex {
  /** The process in front, by its pid and start. */
  readonly process: string;
  /** The conversation the screen shows; null where it does not tell. */
  readonly thread: string | null;
  /** Its rollout; null also for a conversation Codex has not written yet. */
  readonly rollout: Rollout | null;
  readonly rollouts: readonly Rollout[];
  /** Nothing was said in it yet: a thread Codex has not written, or, where none is named, a start screen nobody used. */
  readonly fresh: boolean;
  /** Neither the screen nor a rollout holds anything said in it: a new one, or one the screen does not name. */
  readonly unsaid: boolean;
  /** The screen shows a message Codex took and has not written down. */
  readonly queued: boolean;
  /** When it was looked at, by that machine's clock. */
  readonly now: number;
}

/**
 * The thread Codex's status line names: one of its ` · ` parts, in the last rows, under the composer. A pasted draft
 * stands there too, but no message is typed over a draft, and what it names is no rollout this Codex shows. A line that
 * holds the thread alone counts only under the empty row that ends the composer, as a draft can hold such a row.
 */
export function codexStatusThread(screen: string): string | null {
  const lines = screen.trimEnd().split("\n"), gap = findLastIndex(lines, (row) => row.trim() === "");
  const composer = findLastIndex(lines, (row) => /^›(?:\s|$)/u.test(row));
  if (composer < 0) return null;
  const named = lines.map((row, at) => ({ row, at })).filter(({ row }) => row.trim() !== "").slice(-3)
    .filter(({ row, at }) => at > composer && (row.includes(" · ") || (gap > composer && at > gap)))
    .flatMap(({ row }) => row.split(" · ").map((part) => part.trim()).filter((part) => UUID.test(part)));
  return named.length === 1 ? named[0]!.toLowerCase() : null;
}

const sideInFront = (screen: string): boolean => codexSidebarVisible(screen) || codexChatInFront(screen) === "side";
const statusThread = (screen: string): string | null => sideInFront(screen) ? null : codexStatusThread(screen);
const threadOf = (rollout: Rollout): string => ROLLOUT_NAME.exec(posix.basename(rollout.path))![1]!.toLowerCase();

/** Codex's own notices, which a new conversation can show too. */
const NOTICE = /^•\s+(?:Model changed|Unrecognized command|Working directory changed|Starting MCP servers|Booting MCP server)\b/u;
/** An answer or a tool of a conversation on screen: `•` begins each. */
const answered = (screen: string): boolean => screen.slice(Math.max(0, screen.lastIndexOf("OpenAI Codex (v"))).split("\n").some((row) => /^•\s/u.test(row) && !NOTICE.test(row));
const goesOn = (rollout: Rollout): boolean => baseOf(rollout) !== "" || string(record(header(rollout)?.["payload"]).forked_from_id) !== "";
const baseOf = (rollout: Rollout): string => string(record(record(header(rollout)?.["payload"]).history_base).thread_id).toLowerCase();

/** A conversation as a message was about to be typed there. */
export type Before = MachineCodexShown & Pick<MachineCodex, "now" | "rollout">;

export class MachineCodexes {
  private readonly known = new Map<string, Rollout[]>();
  private readonly copies = new Map<string, Copy>();
  private readonly updating = new Map<string, Promise<string>>();
  /** One write at a time, and none while the copies are removed. The machine is asked outside it. */
  private writing: Promise<unknown> = Promise.resolve();
  private closed = false;
  private running = 0;
  private readonly queued: (() => void)[] = [];
  private readonly last = new Map<string, MachineCodexShown & { pid: number; looked: number; at: number }>();
  /** The last look that found no process in front of a terminal. */
  private readonly gone = new Map<string, number>();
  private looks = 0;
  private readonly glances = new Map<string, Promise<MachineCodexShown | null>>();
  constructor(private readonly home: string, private readonly screen: (terminal: string) => Promise<string>) {}

  get codexHome(): string { return join(this.home, ".codex"); }
  /** As the last look found it; under a menu or a question, which hide it, the conversation it was before. */
  seen(terminal: string): MachineCodexShown | undefined { return this.last.get(terminal); }

  /** Null where no process is in front. Throws where the machine does not say. Never an answer asked for earlier: a send (`first`) rests on it. */
  async look(hc: Core, terminal: string, first = false): Promise<MachineCodex | null> {
    return await this.ask(hc, terminal, await this.front(hc, terminal), first);
  }

  /** `look` for a roster, which asks again and again: the machine runs nothing for it where the screen alone tells. */
  glance(hc: Core, terminal: string): Promise<MachineCodexShown | null> {
    const now = this.glances.get(terminal);
    if (now !== undefined) return now;
    const run = (async () => {
      const front = await this.front(hc, terminal), last = this.last.get(terminal);
      if (front !== null && last?.pid === front.pid) return this.note(terminal, { process: last.process, thread: statusThread(front.screen) }, front);
      return await this.ask(hc, terminal, front, false) && (this.seen(terminal) ?? null);
    })().finally(() => this.glances.delete(terminal));
    this.glances.set(terminal, run);
    return run;
  }

  private note(terminal: string, { process, thread: told }: MachineCodexShown, front: Front): MachineCodexShown {
    const before = this.last.get(terminal);
    // one that began earlier, and waited for the machine
    if (before !== undefined && before.at > front.at) return before;
    if ((this.gone.get(terminal) ?? 0) > front.at) return { process, thread: told };
    this.gone.delete(terminal);
    // only while it is looked at: another conversation may have been opened, with a menu of its own, when nobody did
    const kept = before?.process === process && !codexBoxShown(front.screen) && Date.now() - before.looked < KEPT_MS ? before.thread : null;
    const now = { process, thread: told ?? kept, pid: front.pid, looked: Date.now(), at: front.at };
    this.last.delete(terminal);
    this.last.set(terminal, now);
    if (this.last.size > 256) this.last.delete(this.last.keys().next().value!);
    return now;
  }

  private async front(hc: Core, terminal: string): Promise<Front | null> {
    const at = ++this.looks;
    const [front, screen] = await Promise.all([hc.call("terminal.get", { terminal }), this.screen(terminal)]), pid = front.foreground?.pid;
    if (typeof pid === "number") return { pid, screen, at };
    if ((this.last.get(terminal)?.at ?? 0) > at) return null;
    this.last.delete(terminal);
    this.gone.delete(terminal);
    this.gone.set(terminal, at);
    if (this.gone.size > 256) this.gone.delete(this.gone.keys().next().value!);
    return null;
  }

  private async exec(hc: Core, script: string, args: string[], seconds: number, first = false): Promise<Buffer> {
    if (first) return await exec(hc, script, args, seconds);
    if (this.running >= BACKGROUND_EXECS) await new Promise<void>((go) => this.queued.push(go));
    else this.running++;
    try { return await exec(hc, script, args, seconds); }
    finally { const next = this.queued.shift(); if (next) next(); else this.running--; }
  }

  private async ask(hc: Core, terminal: string, front: Front | null, first: boolean): Promise<MachineCodex | null> {
    if (front === null) return null;
    const { pid, screen } = front, thread = statusThread(screen);
    const known = this.known.get(terminal) ?? [];
    const asked = [String(pid), thread ?? "-", String(LOOK_BYTES), ...known.map((one) => `${one.identity}:${one.path}`)];
    const facts = (await this.exec(hc, LOOK_SH, asked, LOOK_SECONDS, first)).toString("utf8").split("\0");
    const [started, now, args, sure, count] = facts;
    if (started === undefined || args === undefined || count === undefined || facts.length !== 6 + Number(count) * 4) throw new ConversationUnavailable("no_session_path");
    const all = Array.from({ length: Number(count) }, (_, at): Rollout[] => {
      const [path, identity, size, sent] = facts.slice(5 + at * 4, 9 + at * 4) as [string, string, string, string];
      const header = sent === "=" ? known.find((one) => one.identity === identity && one.path === path)?.header : sent;
      return header === undefined || header === "!" ? [] : [{ path, identity, size: Number(size), header }];
    }).flat();
    const rollouts = all.filter((one) => ROLLOUT_NAME.test(posix.basename(one.path)) && interactive(one));
    this.known.delete(terminal);
    // a header still being written is asked for again
    this.known.set(terminal, all.filter((one) => header(one) !== null));
    if (this.known.size > 64) this.known.delete(this.known.keys().next().value!);
    const rollout = rollouts.find((one) => threadOf(one) === thread) ?? null;
    const words = args.split("\n"), unsaid = Number(count) === 0 && !answered(screen) && !words.some((word) => word === "--remote" || word.startsWith("--remote="));
    const fresh = unsaid && (thread !== null ? sure === "1" : codexStartScreenUnused(screen) && !words.some((word) => word === "resume" || word === "fork"));
    const found = { process: `${pid}:${started}`, thread, rollout, rollouts, fresh, unsaid, queued: /^\s+↳\s/mu.test(screen), now: Number(now) * 1000 };
    this.note(terminal, { process: found.process, thread: found.thread }, front);
    return found;
  }

  /** Names a conversation nothing was said in yet: by the thread the status line names, else a start screen nobody used. */
  async unwritten(hc: Core, terminal: string): Promise<string | null> {
    const codex = await this.look(hc, terminal).catch(() => null);
    return codex?.fresh ? `unwritten:codex:${codex.thread ?? `${terminal}:${codex.process}`}` : null;
  }

  /** The conversation the terminal shows, as a file here. */
  async transcript(hc: Core, terminal: string): Promise<string> {
    const codex = await this.look(hc, terminal);
    if (codex === null || codex.rollout === null) throw new ConversationUnavailable("no_session_path");
    return await this.copy(hc, codex, codex.rollout);
  }

  /**
   * Whether Codex wrote down `text`, and no other message, in the conversation `was` since it was looked at. Where that
   * was not named yet: in the new one the same process shows now. Codex writes a message some time after it takes it.
   */
  async recorded(hc: Core, terminal: string, text: string, was: Before, within = RECORDED_MS): Promise<boolean> {
    const written = (said: string) => said.replace(/\r\n?/g, "\n").trim();
    for (const end = Date.now() + within; Date.now() < end; await Bun.sleep(300)) {
      const codex = await this.look(hc, terminal).catch(() => undefined);
      if (codex === undefined) continue;
      if (codex?.process !== was.process || (codex.thread !== null && was.thread !== null && codex.thread !== was.thread)) return false;
      if (codex.rollout === null) continue;
      const path = await this.copy(hc, codex, codex.rollout).catch(() => null);
      if (path === null) continue;
      // from the line its end stood in, so that a message of a moment before is none of these
      const file = Bun.file(path), from = codex.rollout.identity === was.rollout?.identity ? was.rollout.size : 0;
      if (file.size - from > RECORDED_BYTES || (was.thread === null && goesOn(codex.rollout))) return false;
      const tail = await file.slice(Math.max(0, from - 1)).text();
      const asked = parseCodexTranscript(from === 0 ? tail : tail.slice(tail.indexOf("\n") + 1), Infinity).filter((turn) => turn.role === "user");
      const since = asked.filter((turn) => Date.parse(turn.ts ?? "") >= was.now);
      if (since.length === 0 && (was.thread !== null || asked.length === 0)) continue;
      return since.length === 1 && (was.thread !== null || asked.length === 1)
        && written(since[0]!.parts.flatMap((part) => part.kind === "text" ? [part.text] : []).join("\n")) === written(text);
    }
    return false;
  }

  /** The copy here of a rollout, brought up to date, with all it goes on from. */
  async copy(hc: Core, codex: MachineCodex, rollout: Rollout): Promise<string> {
    // a thread can have several: Codex goes on in another one after a step back
    const wanted = new Set([rollout]);
    for (const from of wanted) for (const one of codex.rollouts) if (threadOf(one) === baseOf(from)) wanted.add(one);
    const [path] = await Promise.all([...wanted].map((one) => this.update(hc, one)));
    return path!;
  }

  /** Two terminals can show one conversation, whose copy is one file. */
  private async update(hc: Core, rollout: Rollout): Promise<string> {
    // by its day, as Codex keeps it: nothing of the path the machine names is taken over but its checked file name
    const name = posix.basename(rollout.path), [year, month, day] = name.slice("rollout-".length).split(/[-T]/) as [string, string, string];
    const path = join(this.codexHome, "sessions", year, month, day, name);
    // one under way may have read before this rollout was last written
    while (this.updating.has(path)) await this.updating.get(path)!.catch(() => {});
    const run = this.bring(hc, rollout, path).finally(() => this.updating.delete(path));
    this.updating.set(path, run);
    return await run;
  }

  private async bring(hc: Core, rollout: Rollout, path: string): Promise<string> {
    for (;;) {
      if (this.closed) throw new ConversationUnavailable("transcript_missing");
      const copy = this.copies.get(path), going = copy?.identity === rollout.identity ? copy : undefined;
      const out = await this.exec(hc, READ_SH, [rollout.path, rollout.identity, String(going === undefined ? 0 : going.length - going.end.byteLength), String(CHUNK_BYTES)], READ_SECONDS);
      const first = out.indexOf(0), second = out.indexOf(0, first + 1);
      if (first < 0 || second < 0) throw new ConversationUnavailable("transcript_missing");
      const size = Number(out.toString("utf8", 0, first)), from = Number(out.toString("utf8", first + 1, second)), read = out.subarray(second + 1);
      const written = this.writing.catch(() => {}).then(() => this.keep(path, going, rollout.identity, from, read));
      this.writing = written;
      if (!await written) continue;
      if (from + read.byteLength >= size) return path;
      if (read.byteLength <= OVERLAP_BYTES) throw new ConversationUnavailable("transcript_missing");
    }
  }

  /** False: the bytes do not go on from the copy there is, which is then read afresh. */
  private async keep(path: string, going: Copy | undefined, identity: string, from: number, read: Buffer): Promise<boolean> {
    if (this.closed) throw new ConversationUnavailable("transcript_missing");
    this.copies.delete(path);
    if (going !== undefined && from === going.length - going.end.byteLength && read.subarray(0, going.end.byteLength).equals(going.end)) {
      // removed since, or a write that failed half way
      if ((await stat(path).catch(() => null))?.size !== going.length) return false;
      if (read.byteLength > going.end.byteLength) await appendFile(path, read.subarray(going.end.byteLength));
    } else if (from === 0) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      // put in the old one's place while that still holds its inode: readers tell another rollout by it
      await writeFile(`${path}.new`, read, { mode: 0o600 });
      await rename(`${path}.new`, path);
    } else return false;
    this.copies.set(path, { identity, length: from + read.byteLength, end: Buffer.from(read.subarray(-OVERLAP_BYTES)) });
    return true;
  }

  /** Removes every copy, once a write under way is done. `last`: nothing is written after it. */
  clear(last = false): Promise<void> {
    this.closed ||= last;
    const cleared = this.writing.catch(() => {}).then(() => {
      this.copies.clear();
      return rm(this.codexHome, { recursive: true, force: true });
    });
    this.writing = cleared;
    return cleared;
  }
}

const string = (value: unknown): string => typeof value === "string" ? value : "";

function header(rollout: Rollout): Record<string, unknown> | null {
  try { return record(JSON.parse(rollout.header)); } catch { return null; }
}

const interactive = (rollout: Rollout): boolean => {
  const payload = header(rollout)?.["payload"];
  return payload !== undefined && interactiveCodexRollout(payload, basename(rollout.path));
};

async function exec(hc: Core, script: string, args: string[], seconds: number): Promise<Buffer> {
  const ran = await hc.call("machine.exec", { argv: ["/bin/sh", "-c", script, "ovis-codex", ...args], env: { LC_ALL: "C" }, timeout: seconds }, seconds * 1000 + 1000);
  if (ran.code !== 0 || ran.timed_out || ran.truncated) throw new ConversationUnavailable("no_session_path");
  return Buffer.from(ran.stdout, "base64");
}

let codexes: MachineCodexes | null = null;
const own = (): MachineCodexes => codexes ??= new MachineCodexes(realpathSync(userHome()),
  async (paneId) => (await paneRead({ paneId, source: "recent", lines: 400, stripAnsi: true })).text);

export const clearMachineCodexes = (last = false): Promise<void> => own().clear(last);

/** The process and the conversation of a terminal's Codex; `thread` is null where its screen does not tell it. */
export type MachineCodexShown = Pick<MachineCodex, "process" | "thread">;
/** As the last look found it. */
export const machineCodexSeen = (paneId: string): MachineCodexShown | undefined => codexes?.seen(paneId);

/** How the roster names that conversation: a page sends it back with a message, so what is typed goes where the page was. */
export function machineCodexSession(shown: MachineCodexShown | null | undefined): AgentSessionInfo | null {
  return shown?.thread == null ? null : { agent: "codex", kind: "id", source: OVIS_CODEX_SOURCE, value: shown.thread, selection: shown.process };
}

/** How long a roster waits for the machine, before it shows what was seen last. */
const ROSTER_LOOK_MS = 3_000;

export const seenCodexPane = (pane: PaneInfo): PaneInfo => pane.agent !== "codex" || hcMachine() === null ? pane
  : { ...pane, agent_session: machineCodexSession(machineCodexSeen(pane.pane_id)) };

/** A roster's pane, with the conversation of a Codex on the machine this server shows. */
export async function machineCodexPane(pane: PaneInfo): Promise<PaneInfo> {
  if (pane.agent !== "codex" || hcMachine() === null) return pane;
  await Promise.race([own().glance(coreConnection(), pane.pane_id).catch(() => null), Bun.sleep(ROSTER_LOOK_MS)]);
  return seenCodexPane(pane);
}

/** Asked of the machine now. Null where no process is in front; throws where it does not say. */
export const machineCodexNow = (paneId: string): Promise<MachineCodexShown & Pick<MachineCodex, "fresh" | "unsaid" | "queued" | "now" | "rollout"> | null> => own().look(coreConnection(), paneId, true);

/** The rollout of the Codex in terminal `paneId` of the machine this server shows (hcMachine), as a file here. */
export async function machineCodexTranscript(paneId: string): Promise<{ path: string; codexHome: string }> {
  return { path: await own().transcript(coreConnection(), paneId), codexHome: own().codexHome };
}

/** MachineCodexes.recorded, for terminal `paneId`. */
export const machineCodexRecorded = (paneId: string, text: string, was: Before): Promise<boolean> => own().recorded(coreConnection(), paneId, text, was);

/** MachineCodexes.unwritten, for terminal `paneId`. */
export const machineCodexFresh = (paneId: string): Promise<string | null> => own().unwritten(coreConnection(), paneId);
