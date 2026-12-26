import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { appendFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type { HcConnection } from "../../../../packages/hc/connection.ts";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { findLastIndex } from "../../dialogs/shared.ts";
import { codexChatInFront, codexSidebarVisible } from "../../dialogs/codex-side-chat.ts";
import { coreConnection } from "../../herdr-core/runtime.ts";
import { paneRead } from "../../herdr/client.ts";
import { ConversationUnavailable } from "../common/conversation-shared.ts";
import { codexStartScreenUnused } from "../common/start-screen.ts";
import { matchCodexTranscript, matchShortCodexAnswers } from "./codex.ts";
import { interactiveCodexRollout, ROLLOUT_NAME } from "./codex-rollout-paths.ts";
import { record, UUID } from "./codex-transcript-parser.ts";
import { orWithoutTip, tipStripped } from "./tip/codex-tip.ts";

/**
 * The conversation of a Codex on another machine of the core, where nothing of Ovis runs: that machine's `/bin/sh` reads
 * its files through this PC's core (`machine.exec`), as its user. No process there tells it: the rollouts are held by the
 * app server every Codex of a home shares. So its screen tells it: the thread its status line names, where Codex is set
 * to show it (`thread-id` in `tui.status_line`), else, as for such a Codex here (codex.ts), the one rollout written since
 * that Codex started whose answers it shows. Where not exactly one does, Chat shows the terminal's text. Linux only, as the process is read from /proc.
 */
type Core = Pick<HcConnection, "call">;

/** The end of a rollout its answers are looked for in, and the most rollouts weighed: together under hc's 8 MB for one call. */
const TAIL_BYTES = 256 * 1024;
const MOST = 16;
const CHUNK_BYTES = 6_000_000;
const OVERLAP_BYTES = 1024;
const LOOK_SECONDS = 10;
const READ_SECONDS = 20;

/**
 * `$1` Codex's pid, `$2` the most of a rollout's end to send, `$3` the most rollouts, `$4` the thread its screen names
 * (or `-`), then the rollouts known already
 * (device:inode:size). Prints, each NUL-terminated, the process's start, its arguments, how many rollouts there are, and
 * for each its path, device:inode, size, header line and end; `=` for both of a known one. A rollout counts when it was
 * written since the process started, or the screen or the arguments name it, or one of those was forked from it.
 */
const LOOK_SH = `p=$1 end=$2 most=$3 told=$4; shift 4; known=" $* "
born() { sed 's/.*) //' "/proc/$p/stat" | cut -d ' ' -f 20; }
start=$(born) && [ -n "$start" ] || exit 3
args=$(tr '\\000' '\\n' < "/proc/$p/cmdline") || exit 3
home=$(tr '\\000' '\\n' < "/proc/$p/environ" | sed -n 's/^CODEX_HOME=//p' | head -n 1)
case $home in "") home=$HOME/.codex ;; /*) ;; *) exit 4 ;; esac
store=$(cd -P "$home/sessions" 2>/dev/null && pwd) || store=
up=$(cut -d . -f 1 /proc/uptime) hz=$(getconf CLK_TCK) || exit 3
files=
if [ -n "$store" ]; then
  files=$(find "$store" -type f -name 'rollout-*.jsonl' -mmin "-$(((up - start / hz) / 60 + 2))" -exec ls -t {} + | head -n "$most")
  named() { find "$store" -type f -name "rollout-*-$1*.jsonl" | head -n 2; }
  more=$(for id in $(printf '%s\\n' "$args" "$told" | grep -Eix '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}' | sort -u | head -n 3); do named "$id"; done
    printf '%s\\n' "$files" | while IFS= read -r f; do [ -n "$f" ] && head -n 1 "$f" | head -c 262144 | grep -Eo '"(forked_from_id|thread_id)":"[0-9a-fA-F-]{36}"' | cut -d '"' -f 4 | head -n 2; done | sort -u | head -n "$most" | while read -r id; do named "$id"; done)
  files=$(printf '%s\\n%s\\n' "$files" "$more" | awk 'NF && !seen[$0]++')
fi
[ "$(born)" = "$start" ] || exit 3
printf '%s\\000%s\\000%s\\000' "$(cat /proc/sys/kernel/random/boot_id):$start" "$args" "$(printf '%s\\n' "$files" | grep -c .)"
printf '%s\\n' "$files" | while IFS= read -r f; do
  [ -n "$f" ] || continue
  is=$(stat -c %d:%i:%s -- "$f") || is=0:0:0
  printf '%s\\000%s\\000%s\\000' "$f" "\${is%:*}" "\${is##*:}"
  case $known in *" $is "*) printf '=\\000=\\000' ;; *)
    head -n 1 "$f" | head -c 262144 | tr -d '\\000'; printf '\\000'
    tail -c "$end" "$f" | tr -d '\\000'; printf '\\000' ;; esac
done`;

/** `$1` a rollout, `$2` its device:inode, `$3` where to go on from, `$4` the most to send. Prints its size and the offset, each NUL-terminated, and the bytes. */
const READ_SH = `exec 3< "$1" || exit 4
[ "$(stat -L -c %d:%i /dev/fd/3)" = "$2" ] || exit 4
size=$(stat -L -c %s /dev/fd/3) from=$3
[ "$from" -le "$size" ] || from=0
printf '%s\\000%s\\000' "$size" "$from"
tail -c "+$((from + 1))" <&3 | head -c "$4"`;

interface Rollout { path: string; identity: string; size: number; header: string; tail: string }
interface Copy { path: string; identity: string; length: number; end: Buffer }

export interface MachineCodex {
  /** The process in front, by its pid and start. */
  readonly process: string;
  readonly args: string[];
  /** The conversation the screen shows; null where it does not tell. */
  readonly thread: string | null;
  /** Its rollout; null also for a conversation Codex has not written yet. */
  readonly rollout: Rollout | null;
  readonly rollouts: readonly Rollout[];
}

/**
 * The thread Codex's status line names: one of its ` · ` parts, in the last rows, under the composer. A pasted draft
 * stands there too, but no message is typed over a draft, and what it names is no rollout this Codex shows.
 */
export function codexStatusThread(screen: string): string | null {
  const rows = screen.split("\n").filter((row) => row.trim() !== ""), composer = findLastIndex(rows, (row) => /^›(?:\s|$)/u.test(row));
  if (composer < 0) return null;
  const named = rows.slice(Math.max(composer + 1, rows.length - 3)).filter((row) => row.includes(" · "))
    .flatMap((row) => row.split(" · ").map((part) => part.trim()).filter((part) => UUID.test(part)));
  return named.length === 1 ? named[0]!.toLowerCase() : null;
}

const threadOf = (rollout: Rollout): string => ROLLOUT_NAME.exec(posix.basename(rollout.path))![1]!.toLowerCase();

async function shown(screen: string, rollouts: readonly Rollout[]): Promise<Rollout | null> {
  const candidates = rollouts.map((rollout) => ({ path: rollout.path, cut: rollout.size > Buffer.byteLength(rollout.tail),
    // the first line of a cut end is the rest of one
    text: rollout.size > Buffer.byteLength(rollout.tail) ? rollout.tail.slice(rollout.tail.indexOf("\n") + 1) : rollout.tail }));
  const path = await orWithoutTip(screen, (text) => matchCodexTranscript(text, candidates) ?? matchShortCodexAnswers(text, candidates),
    async (text) => tipStripped(text, candidates));
  return rollouts.find((rollout) => rollout.path === path) ?? null;
}

export class MachineCodexes {
  private readonly known = new Map<string, Rollout[]>();
  private readonly copies = new Map<string, Copy>();
  private writing: Promise<unknown> = Promise.resolve();
  private closed = false;
  constructor(private readonly home: string, private readonly screen: (terminal: string) => Promise<string>) {}

  get codexHome(): string { return join(this.home, ".codex"); }

  /** Null where no process is in front. Throws where the machine does not say. */
  async look(hc: Core, terminal: string): Promise<MachineCodex | null> {
    const [front, screen] = await Promise.all([hc.call("terminal.get", { terminal }), this.screen(terminal)]), told = codexStatusThread(screen);
    const pid = front.foreground?.pid;
    if (typeof pid !== "number") return null;
    const known = this.known.get(terminal) ?? [];
    const facts = (await exec(hc, LOOK_SH, [String(pid), String(TAIL_BYTES), String(MOST), told ?? "-", ...known.map((one) => `${one.identity}:${one.size}`)], LOOK_SECONDS)).toString("utf8").split("\0");
    const [started, args, count] = facts;
    if (started === undefined || args === undefined || count === undefined || facts.length !== 4 + Number(count) * 5) throw new ConversationUnavailable("no_session_path");
    const all = Array.from({ length: Number(count) }, (_, at): Rollout | undefined => {
      const [path, identity, size, header, tail] = facts.slice(3 + at * 5, 8 + at * 5) as [string, string, string, string, string];
      if (header === "=" && tail === "=") return known.find((one) => one.identity === identity && one.size === Number(size) && one.path === path);
      return { path, identity, size: Number(size), header, tail };
    });
    const rollouts = all.filter((one): one is Rollout => one !== undefined && ROLLOUT_NAME.test(posix.basename(one.path)) && interactive(one));
    this.known.set(terminal, all.filter((one) => one !== undefined));
    if (this.known.size > 256) this.known.delete(this.known.keys().next().value!);
    const side = codexSidebarVisible(screen) || codexChatInFront(screen) === "side";
    const rollout = side ? null : told === null ? await shown(screen, rollouts) : rollouts.find((one) => threadOf(one) === told) ?? null;
    return { process: `${pid}:${started}`, args: args.split("\n").filter(Boolean), thread: side ? null : told ?? (rollout && threadOf(rollout)), rollout, rollouts };
  }

  /** The copy here of a rollout, brought up to date, with those it goes on from. */
  copy(hc: Core, codex: MachineCodex, rollout: Rollout): Promise<string> {
    const copied = this.writing.catch(() => {}).then(async () => {
      const path = await this.update(hc, rollout);
      for (let from = rollout, depth = 0; depth < 32; depth++) {
        const base: string = string(record(record(record(JSON.parse(from.header)).payload).history_base).thread_id).toLowerCase();
        const next: Rollout | undefined = UUID.test(base) ? codex.rollouts.find((one) => threadOf(one) === base) : undefined;
        if (next === undefined || next === from) break;
        await this.update(hc, next);
        from = next;
      }
      return path;
    });
    this.writing = copied;
    return copied;
  }

  private async update(hc: Core, rollout: Rollout): Promise<string> {
    if (this.closed) throw new ConversationUnavailable("transcript_missing");
    // by its day, as Codex keeps it: nothing of the path the machine names is taken over but its checked file name
    const name = posix.basename(rollout.path), [year, month, day] = name.slice("rollout-".length).split(/[-T]/) as [string, string, string];
    const path = join(this.codexHome, "sessions", year, month, day, name);
    for (;;) {
      const copy = this.copies.get(path), going = copy?.identity === rollout.identity ? copy : undefined;
      const out = await exec(hc, READ_SH, [rollout.path, rollout.identity, String(going === undefined ? 0 : going.length - going.end.byteLength), String(CHUNK_BYTES)], READ_SECONDS);
      const first = out.indexOf(0), second = out.indexOf(0, first + 1);
      if (first < 0 || second < 0) throw new ConversationUnavailable("transcript_missing");
      const size = Number(out.toString("utf8", 0, first)), from = Number(out.toString("utf8", first + 1, second)), read = out.subarray(second + 1);
      this.copies.delete(path);
      if (going !== undefined && from === going.length - going.end.byteLength && read.subarray(0, going.end.byteLength).equals(going.end)
        && (await stat(path).catch(() => null))?.size === going.length) {
        if (read.byteLength > going.end.byteLength) await appendFile(path, read.subarray(going.end.byteLength));
        else if (going.length < size) throw new ConversationUnavailable("transcript_missing");
      } else if (from === 0) {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        // put in the old one's place while that still holds its inode: readers tell another rollout by it
        await writeFile(`${path}.new`, read, { mode: 0o600 });
        await rename(`${path}.new`, path);
      } else continue;
      this.copies.set(path, { path, identity: rollout.identity, length: from + read.byteLength, end: Buffer.from(read.subarray(-OVERLAP_BYTES)) });
      if (from + read.byteLength >= size) return path;
    }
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

function interactive(rollout: Rollout): boolean {
  try { return interactiveCodexRollout(record(JSON.parse(rollout.header)).payload, basename(rollout.path)); } catch { return false; }
}

async function exec(hc: Core, script: string, args: string[], seconds: number): Promise<Buffer> {
  const ran = await hc.call("machine.exec", { argv: ["/bin/sh", "-c", script, "ovis-codex", ...args], env: { LC_ALL: "C" }, timeout: seconds }, seconds * 1000 + 1000);
  if (ran.code !== 0 || ran.timed_out || ran.truncated) throw new ConversationUnavailable("no_session_path");
  return Buffer.from(ran.stdout, "base64");
}

let codexes: MachineCodexes | null = null;
const own = (): MachineCodexes => codexes ??= new MachineCodexes(realpathSync(userHome()),
  async (paneId) => (await paneRead({ paneId, source: "recent", lines: 400, stripAnsi: true })).text);

export const clearMachineCodexes = (last = false): Promise<void> => own().clear(last);

/** What Chat last showed of each terminal's Codex. Its `visit` ends with the process, or once another conversation is shown. */
const visits = new Map<string, { visit: string; process: string; thread: string | null }>();
export const machineCodexVisit = (paneId: string): string | undefined => visits.get(paneId)?.visit;

function seen(paneId: string, process: string, thread: string | null): void {
  const before = visits.get(paneId);
  // a conversation told only now is the one whose text the terminal showed all along
  const same = before !== undefined && before.process === process && (before.thread === null || before.thread === thread);
  visits.delete(paneId);
  visits.set(paneId, { visit: same ? before.visit : randomUUID(), process, thread });
  if (visits.size > 4096) visits.delete(visits.keys().next().value!);
}

/** The rollout of the Codex in terminal `paneId` of the machine this server shows (hcMachine), as a file here. */
export async function machineCodexTranscript(paneId: string): Promise<{ path: string; codexHome: string }> {
  const hc = coreConnection(), codex = await own().look(hc, paneId);
  if (codex === null) throw new ConversationUnavailable("no_session_path");
  const path = codex.rollout === null ? null : await own().copy(hc, codex, codex.rollout);
  seen(paneId, codex.process, codex.thread);
  if (path === null) throw new ConversationUnavailable("no_session_path");
  return { path, codexHome: own().codexHome };
}

/** A Codex there whose conversation is not written yet: the one its status line names, else a start screen nobody used. */
export async function machineCodexFresh(paneId: string, screen: string): Promise<string | null> {
  const codex = await own().look(coreConnection(), paneId).catch(() => null);
  if (codex === null || codex.rollout !== null) return null;
  if (codex.thread !== null) return `unwritten:codex:${codex.thread}`;
  return !codexStartScreenUnused(screen) || codex.args.some((word) => word === "resume" || word === "fork") ? null : `unwritten:codex:${paneId}:${codex.process}`;
}

/**
 * Whether the terminal still shows what Chat showed at `visit`: that process, and that conversation. Where Chat could tell
 * none it showed the terminal's own text, and the process alone counts. Null: the screen does not tell it now.
 */
export async function machineCodexSame(paneId: string, visit: string | undefined): Promise<boolean | null> {
  const before = visits.get(paneId);
  if (visit === undefined || before?.visit !== visit) return false;
  const codex = await own().look(coreConnection(), paneId);
  if (codex?.process !== before.process) return false;
  if (before.thread === null) return true;
  return codex.thread === null ? null : codex.thread === before.thread;
}
