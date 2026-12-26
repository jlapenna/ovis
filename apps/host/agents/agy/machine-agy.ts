import { Database } from "bun:sqlite";
import { mkdirSync, realpathSync } from "node:fs";
import { appendFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HcConnection } from "../../../../packages/hc/connection.ts";
import { userHome } from "../../../../packages/protocol/user-home.ts";
import { coreConnection } from "../../herdr-core/runtime.ts";
import { ConversationUnavailable } from "../common/conversation-shared.ts";

/**
 * The conversation of an Antigravity on another machine of the core, where nothing of Ovis runs: that machine's
 * `/bin/sh` tells it through this PC's core (`machine.exec`), from the pid hc names in front of the terminal, by the
 * proof agy-presence.ts asks of an Antigravity here: the one presence lock that process holds. Linux only, as the lock's
 * owner is read from /proc. For Chat the ledger's bytes, and of the database only the columns Chat's reader asks for,
 * are kept in the private home folder that machine's server runs with (machine-bridge.ts).
 */
type Core = Pick<HcConnection, "call">;

/** Under hc's 8 MB of output for one call, with room for the facts before the bytes. */
const CHUNK_BYTES = 6_000_000;
/** How much of the copy's end is read again each time: it no longer matches where the ledger was rewritten. */
const OVERLAP_BYTES = 1024;
const LOOK_SECONDS = 5;
const READ_SECONDS = 20;

/**
 * `$1` Agy's pid. For a read also `$2` the ledger (device:inode) the copy here is of, `$3` where to go on from, `$4` the
 * most to send. Prints, each NUL-terminated: the process's start, `held`, `none` or `unclear` for its lock, the session,
 * the ledger's and the database's device:inode, the process's arguments, and the database's steps. A read then prints the ledger's size, the offset the
 * bytes start at, and the bytes. The size is taken before the steps are read: Agy writes the ledger first.
 */
const SCRIPT = `p=$1 had=$2 from=$3 max=$4
born() { sed 's/.*) //' "/proc/$p/stat" | cut -d ' ' -f 20; }
file() { [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %h -- "$1")" = 1 ] && [ "$(cd -P "\${1%/*}" && pwd)" = "\${1%/*}" ] && stat -c %d:%i -- "$1"; }
start=$(born) && [ -n "$start" ] || exit 3
fds=$(ls -l "/proc/$p/fd") || exit 3
state=none lock=
for n in $(printf '%s\\n' "$fds" | sed -n 's/^.* \\([0-9][0-9]*\\) -> .*\\/presence\\/[^/]*$/\\1/p'); do
  path=$(readlink "/proc/$p/fd/$n") || continue
  name=\${path##*/}
  printf '%s\\n' "$name" | grep -Eiq '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.lock( \\(deleted\\))?$' || continue
  is=$(file "$path") && [ "$is" = "$(stat -L -c %d:%i -- "/proc/$p/fd/$n")" ] &&
    grep -Eq "^lock:[[:space:]]+[0-9]+: (FLOCK|POSIX)[[:space:]]+ADVISORY[[:space:]]+WRITE[[:space:]]+$p[[:space:]]+[0-9a-fA-F]+:[0-9a-fA-F]+:\${is#*:}[[:space:]]+0[[:space:]]+EOF" "/proc/$p/fdinfo/$n" || { state=unclear; break; }
  if [ -n "$lock" ] && [ "$lock" != "$path" ]; then state=unclear; break; fi
  state=held lock=$path
done
id= ledger= db= size=0
if [ $state = held ]; then
  root=\${lock%/presence/*} id=\${lock##*/} id=\${id%.lock}
  log=$root/brain/$id/.system_generated/logs/transcript_full.jsonl data=$root/conversations/$id.db
  if [ -e "$log" ] || [ -L "$log" ]; then ledger=$(file "$log") || { state=unclear; ledger=; }; fi
  if [ -n "$ledger" ]; then exec 3< "$log"; [ "$(stat -L -c %d:%i /dev/fd/3)" = "$ledger" ] || exit 4; size=$(stat -L -c %s /dev/fd/3); fi
  db=$(file "$data") || db=
fi
steps() {
  case $data in *[?%#]*) return 1 ;; esac
  # a database without its side files is opened so that SQLite makes none beside it
  if [ -e "$data-wal" ] && [ -e "$data-shm" ]; then how=mode=ro; else how=immutable=1; fi
  for kind in step_type 0; do
    ask="SELECT idx, status, $kind FROM steps ORDER BY idx LIMIT 100001"
    if command -v sqlite3 >/dev/null 2>&1; then sqlite3 -init /dev/null -batch -readonly -list -separator ' ' -cmd '.timeout 1000' "file:$data?$how" "$ask" 2>/dev/null && return 0
    else python3 -I -c 'import sqlite3, sys
for row in sqlite3.connect(sys.argv[1], uri=True, timeout=1).execute(sys.argv[2]): print(*row)' "file:$data?$how" "$ask" 2>/dev/null && return 0; fi
  done
  return 1
}
rows=-
if [ -n "$db" ] && { [ -n "$max" ] || [ -z "$ledger" ]; }; then rows=$(steps) || rows=-; fi
args=$(tr '\\000' '\\n' < "/proc/$p/cmdline") || exit 3
[ "$(born)" = "$start" ] || exit 3
printf '%s\\000' "$(cat /proc/sys/kernel/random/boot_id):$start" "$state" "$id" "$ledger" "$db" "$args" "$rows"
[ -n "$max" ] || exit 0
[ "$ledger" = "$had" ] && [ "$from" -le "$size" ] || from=0
printf '%s\\000%s\\000' "$size" "$from"
[ -n "$ledger" ] || exit 0
left=$((size - from))
[ "$left" -le "$max" ] || left=$max
tail -c "+$((from + 1))" <&3 | head -c "$left"`;

/** What the Agy in front of a terminal of the machine holds. */
export interface MachineAgy {
  readonly pid: number;
  readonly started: string;
  /** null: it holds no lock. `unclear`: more than one, or one that does not prove its owner. */
  readonly session: string | null;
  readonly unclear: boolean;
  /** device:inode there, null for one not written yet */
  readonly ledger: string | null;
  readonly database: string | null;
  readonly args: string[];
  /** The database's steps (idx, status, step_type); null where they could not be read, or were not asked for. */
  readonly steps: [number, number, number][] | null;
}
interface Copy { path: string; identity: string; length: number; end: Buffer }

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTITY = /^\d+:\d+$/;

function parsed(pid: number, facts: string[]): MachineAgy {
  const [started, state, session, ledger, database, args, rows] = facts as [string, string, string, string, string, string, string];
  if (facts.length < 7 || !/^[0-9a-f-]+:\d+$/.test(started) || !["held", "none", "unclear"].includes(state)
    || (state === "held" && !SESSION.test(session)) || [ledger, database].some((is) => is !== "" && !IDENTITY.test(is))) throw new ConversationUnavailable("no_session_path");
  const steps = rows === "-" ? null : rows.split("\n").filter(Boolean).map((row) => row.split(" ").map(Number) as [number, number, number]);
  if (steps?.some((row) => row.length !== 3 || !row.every(Number.isSafeInteger))) throw new ConversationUnavailable("no_session_path");
  return { pid, started, session: state === "held" ? session : null, unclear: state === "unclear", ledger: ledger || null, database: database || null,
    args: args.split("\n").filter(Boolean), steps };
}

export class MachineAgys {
  private readonly copies = new Map<string, Copy>();
  private readonly running = new Map<string, Promise<MachineAgy | null>>();
  private closed = false;
  /** One write at a time: two terminals can show one conversation, whose copy is one file. */
  private writing: Promise<unknown> = Promise.resolve();
  constructor(private readonly home: string) {}

  /** Where the copy of a conversation's ledger is, whether or not there is one yet. */
  ledgerPath(session: string): string {
    return join(this.home, ".gemini", "antigravity-cli", "brain", session, ".system_generated", "logs", "transcript_full.jsonl");
  }

  /** Null where no process is in front. Throws where the machine does not say. Never an answer asked for earlier: a send rests on it. */
  async look(hc: Core, terminal: string): Promise<MachineAgy | null> {
    const pid = await front(hc, terminal);
    return pid === null ? null : parsed(pid, (await ask(hc, [String(pid)], 7, LOOK_SECONDS)).facts);
  }

  /** `look`, with the copy of what it holds brought up to date for Chat's reader. Reads of one terminal that overlap are one. */
  read(hc: Core, terminal: string): Promise<MachineAgy | null> {
    return this.once(terminal, async () => {
      for (;;) {
        const pid = await front(hc, terminal);
        if (pid === null) return null;
        const copy = this.copies.get(terminal);
        const { facts, rest } = await ask(hc, [String(pid), copy?.identity ?? "", String(copy === undefined ? 0 : copy.length - copy.end.byteLength), String(CHUNK_BYTES)], 9, READ_SECONDS);
        const agy = parsed(pid, facts), size = Number(facts[7]), from = Number(facts[8]);
        if (agy.session === null) return agy;
        const path = this.ledgerPath(agy.session);
        const whole = await (this.writing = this.writing.catch(() => {}).then(async () => {
          if (this.closed) throw new ConversationUnavailable("transcript_missing");
          const kept = agy.ledger === null ? await rm(path, { force: true }).then(() => { this.copies.delete(terminal); return true; })
            : await this.keep(terminal, copy, path, agy.ledger, from, rest);
          // the ledger first, as Agy writes them: a step the database has and the ledger not yet is an ordinary moment
          if (kept) await this.keepSteps(agy.session!, agy.steps);
          return kept;
        }));
        if (whole && (agy.ledger === null || from + rest.byteLength >= size)) return agy;
        if (whole && rest.byteLength <= OVERLAP_BYTES) throw new ConversationUnavailable("transcript_missing");
      }
    });
  }

  private once(key: string, work: () => Promise<MachineAgy | null>): Promise<MachineAgy | null> {
    const now = this.running.get(key);
    if (now !== undefined) return now;
    const run = work().finally(() => this.running.delete(key));
    this.running.set(key, run);
    return run;
  }

  /** False: the bytes do not go on from the copy there is, which is then read afresh. */
  private async keep(terminal: string, copy: Copy | undefined, path: string, identity: string, from: number, read: Buffer): Promise<boolean> {
    this.copies.delete(terminal);
    if (copy !== undefined && copy.path === path && copy.identity === identity && from === copy.length - copy.end.byteLength
      && read.subarray(0, copy.end.byteLength).equals(copy.end)) {
      // another terminal's read, or a write that failed half way, left it longer than this one knows
      if ((await stat(path).catch(() => null))?.size !== copy.length) return false;
      if (read.byteLength > copy.end.byteLength) await appendFile(path, read.subarray(copy.end.byteLength));
    } else if (from === 0) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      // put in the old one's place while that still holds its inode: readers tell another ledger by it
      await writeFile(`${path}.new`, read, { mode: 0o600 });
      await rename(`${path}.new`, path);
    } else return false;
    this.copies.set(terminal, { path, identity, length: from + read.byteLength, end: Buffer.from(read.subarray(-OVERLAP_BYTES)) });
    return true;
  }

  /** The steps as a database of their own, where Chat's reader looks for Agy's (agyDatabasePath). Unchanged ones are left alone. */
  private async keepSteps(session: string, steps: MachineAgy["steps"]): Promise<void> {
    const path = join(this.home, ".gemini", "antigravity-cli", "conversations", `${session}.db`);
    if (steps === null) { await rm(path, { force: true }); this.kept.delete(path); return; }
    const rows = JSON.stringify(steps);
    if (this.kept.get(path) === rows) return;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const next = `${path}.new`;
    await rm(next, { force: true });
    await writeFile(next, "", { mode: 0o600 });
    const db = new Database(next);
    try {
      db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER NOT NULL, step_type INTEGER NOT NULL)");
      const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?)");
      db.transaction(() => { for (const row of steps) insert.run(...row); })();
      insert.finalize();
    } finally { db.close(); }
    await rename(next, path);
    this.kept.set(path, rows);
  }
  private readonly kept = new Map<string, string>();

  /** Removes every copy, once a write under way is done. `last`: nothing is written after it. */
  clear(last = false): Promise<void> {
    this.closed ||= last;
    const cleared = this.writing.catch(() => {}).then(() => {
      this.copies.clear();
      this.kept.clear();
      return rm(join(this.home, ".gemini"), { recursive: true, force: true });
    });
    this.writing = cleared;
    return cleared;
  }
}

async function front(hc: Core, terminal: string): Promise<number | null> {
  const pid = (await hc.call("terminal.get", { terminal })).foreground?.pid;
  return typeof pid === "number" ? pid : null;
}

async function ask(hc: Core, args: string[], count: number, seconds: number): Promise<{ facts: string[]; rest: Buffer }> {
  const ran = await hc.call("machine.exec", { argv: ["/bin/sh", "-c", SCRIPT, "ovis-agy", ...args], env: { LC_ALL: "C" }, timeout: seconds }, seconds * 1000 + 1000);
  if (ran.code !== 0 || ran.timed_out || ran.truncated) throw new ConversationUnavailable("no_session_path");
  const out = Buffer.from(ran.stdout, "base64"), facts: string[] = [];
  let at = 0;
  for (let end = out.indexOf(0); end !== -1 && facts.length < count; end = out.indexOf(0, at)) {
    facts.push(out.toString("utf8", at, end));
    at = end + 1;
  }
  if (facts.length < count) throw new ConversationUnavailable("no_session_path");
  return { facts, rest: out.subarray(at) };
}

let agys: MachineAgys | null = null;
// Chat's reader refuses a ledger whose path goes through a link
const own = (): MachineAgys => agys ??= new MachineAgys(realpathSync(userHome()));

export const clearMachineAgys = (last = false): Promise<void> => own().clear(last);
export const machineAgyLedger = (session: string): string => own().ledgerPath(session);
/** The Agy in front of terminal `terminal` of the machine this server shows (hcMachine); with `copy`, its conversation is brought here for Chat. */
export const machineAgy = (terminal: string, copy = false): Promise<MachineAgy | null> => copy ? own().read(coreConnection(), terminal) : own().look(coreConnection(), terminal);
