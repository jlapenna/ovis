import { sessionBinding } from "../../../packages/protocol/live-session.ts";
import type { ClientMessage } from "../../../packages/protocol/protocol.ts";
import type { PaneInfo } from "../../../packages/protocol/runtime-api.ts";
import { inputRowState, screenFromAnsi } from "../../../packages/protocol/input-row.ts";
import { canQueueText } from "../../../packages/protocol/submit.ts";
import { AGENT_INPUT_DRAFT_MESSAGE, MACHINE_SWITCHED_MESSAGE, MACHINE_UNCONFIRMED_MESSAGE } from "../../../packages/protocol/submit-outcome.ts";
import { agyBoxOnScreen } from "../agents/agy/agy-input.ts";
import { agyOpeningVisit, agyVisit, agyVisitStore, resolveAgyStore } from "../agents/agy/agy-store.ts";
import { type Before, machineCodexNow, machineCodexRecorded, machineCodexSession, type MachineCodexShown } from "../agents/codex/machine-codex.ts";
import { codexChatInFront } from "../dialogs/codex-side-chat.ts";
import { codexOwnScreenOpen } from "../dialogs/codex.ts";
import { closeMention } from "../agents/common/command-driver.ts";
import { claudeInputDraft } from "../agents/claude/claude-input.ts";
import { claudeGeneration, machineClaudeNow } from "../agents/claude/claude-selection.ts";
import { hcMachine } from "../herdr-core/runtime.ts";
import { HerdrError, paneGet, paneRead } from "../herdr/client.ts";
import { noteSubmitted, prepareCommandSend } from "../panes/command-sends.ts";
import { agyBinding, agySelection } from "../panes/agy-selection.ts";
import type { Writer } from "../terminal/input-ledger.ts";
import { inputController } from "../terminal/input-ledger.ts";
import { claudeBox } from "./claude-box.ts";
import { closeBackslash, refusedFirstWrite } from "./composer.ts";
import { targetChanged } from "./pending-dispatch.ts";

const holdMessage = (name: string) => `Ovis cannot keep a message for later for ${name} on another PC. Send it now: if it is working, it takes the message next.`;
const commandMessage = (name: string) => `${name} is working, and Ovis cannot keep a command or a file mention for later on another PC. Send it when ${name} is done.`;
const UNNAMED_MESSAGE = "Ovis did not say which Codex conversation this message is for; nothing was typed. Reload the page, then send it from the message box.";
const MACHINE_SILENT_MESSAGE = "The other PC did not say which conversation is open in this terminal; nothing was typed. Send it again.";
const boxMessage = (name: string) => `${name} shows no input box in the terminal, as under a menu or a question. Close it there, then send.`;
/** The commands that change or end the conversation in the terminal themselves. */
const LEAVES = /^\s*\/(?:clear|new|reset|resume|continue|branch|fork|exit|quit|background|bg)(?:\s|$)/u;
/**
 * An answer that took longer than this (a send over ssh takes some 0.5 s) may be to a send hc held for somebody typing
 * there, who may have opened a menu since the box was read. hc does not tell: it calls a send that a menu took `started`.
 */
const HELD_MS = 1_500;
/** How long what the machine answered counts as now. */
const SURE_MS = 20;

type Submit = Extract<ClientMessage, { type: "submit" }>;

/** A chat message for the agent: no typed line, held copy, or answer to a box or a withheld Enter, which this PC's own path reads the screen for. */
const plain = (message: Submit): boolean => message.typed !== true && message.resend_id === undefined
  && message.clear_draft === undefined && message.withheld === undefined && message.send_anyway === undefined;

/** What stands where Claude's input box should be empty, or null. One read, colors included: they tell its grey suggestion from a draft. */
async function claudeBoxTaken(paneId: string): Promise<HerdrError | null> {
  const colors = (await paneRead({ paneId, source: "visible", format: "ansi" })).text;
  const screen = Bun.stripANSI(colors), box = claudeBox(screen, colors, undefined);
  if (box === "none" || box === "waits") return new HerdrError("agent_not_ready", boxMessage("Claude Code"));
  return box === "empty" || !claudeInputDraft(screen, colors) ? null : new HerdrError("input_draft", AGENT_INPUT_DRAFT_MESSAGE);
}

async function agyBoxTaken(paneId: string): Promise<HerdrError | null> {
  const box = agyBoxOnScreen((await paneRead({ paneId, source: "visible", format: "ansi" })).text);
  return box === "empty" ? null : box === null ? new HerdrError("agent_not_ready", boxMessage("Antigravity")) : new HerdrError("input_draft", AGENT_INPUT_DRAFT_MESSAGE);
}

async function codexBoxTaken(paneId: string): Promise<HerdrError | null> {
  const colors = (await paneRead({ paneId, source: "visible", format: "ansi" })).text, text = Bun.stripANSI(colors);
  const box = codexOwnScreenOpen(text) || codexChatInFront(text) === "side" ? "gone" : inputRowState("codex", screenFromAnsi(colors));
  return box === "ready" ? null : box === "draft" ? new HerdrError("input_draft", AGENT_INPUT_DRAFT_MESSAGE) : new HerdrError("agent_not_ready", boxMessage("Codex"));
}

/** What the page and Ovis knew of the conversation when the message came, for one that names none. */
interface Arrived { readonly claude: string | undefined; agy: string | undefined; codex: MachineCodexShown | undefined; before?: Before | undefined }

interface MachineAgent {
  readonly name: string;
  readonly boxTaken: (paneId: string) => Promise<HerdrError | null>;
  /** Whether the terminal still shows the conversation the message was written for, asked of the machine. Null: it does not say. */
  readonly same: (pane: PaneInfo, target: string | undefined, lifetime: string | undefined, arrived: Arrived) => Promise<boolean | null>;
  /** The same once the message was typed. */
  readonly still: MachineAgent["same"];
  /** Whether the agent wrote the message down in the conversation: proof of one that took long. */
  readonly recorded?: (paneId: string, text: string, arrived: Arrived) => Promise<boolean>;
}

const sameClaude: MachineAgent["same"] = async (pane, target, lifetime, arrived) => {
  const now = await machineClaudeNow({ ...pane, agent_session: null });
  if (now === null) return null;
  return target !== undefined ? sessionBinding(now, lifetime) === target : arrived.claude !== undefined && claudeGeneration(pane.pane_id) === arrived.claude;
};

/** What the terminal's Codex shows now against what the message was for: false for another one, null where the screen does not tell. */
async function codexNow(pane: PaneInfo, target: string | undefined, lifetime: string | undefined, arrived: Arrived, typed = false): Promise<boolean | null> {
  const now = await machineCodexNow(pane.pane_id), before = arrived.codex;
  if (now === null) return false;
  // one that waits in Codex could be the same text, written down later
  if (!typed) arrived.before = !now.queued && (now.thread !== null || now.unsaid) ? now : undefined;
  const told = now.thread !== null, same = now.process === before?.process;
  if (target !== undefined) return sessionBinding({ ...pane, agent_session: machineCodexSession(now) }, lifetime) === target || (!told && same ? null : false);
  if (typed) return same && (now.thread === before.thread || before.thread === null) || (!told && same ? null : false);
  // a page that shows a conversation names it ("codex-target-all"): one that names none showed none. A new Codex is
  // named here a moment before the page hears of it, and what nothing was said in is no other conversation
  if (!now.fresh && (told || !same || before.thread !== null)) {
    if (!told && same) return null;
    throw new HerdrError("agent_not_ready", UNNAMED_MESSAGE);
  }
  arrived.codex = now;
  return true;
}

const CODEX: MachineAgent = {
  name: "Codex", boxTaken: codexBoxTaken,
  same: (pane, target, lifetime, arrived) => codexNow(pane, target, lifetime, arrived).catch((error: unknown) => { if (error instanceof HerdrError && error.message === UNNAMED_MESSAGE) throw error; return null; }),
  // the answer is not on the screen yet, so what does not tell the conversation then is no switch, and one told only now began with the message
  still: async (pane, target, lifetime, arrived) => {
    const now = await codexNow(pane, target, lifetime, arrived, true).catch(() => undefined);
    return now === undefined ? null : now ?? true;
  },
  // a Codex that is still starting, or a slow machine, takes some 2 s to take a message
  recorded: async (paneId, text, arrived) => arrived.before !== undefined && await machineCodexRecorded(paneId, text, arrived.before),
};

const AGENTS: Readonly<Record<string, MachineAgent>> = {
  codex: CODEX,
  claude: { name: "Claude Code", boxTaken: claudeBoxTaken, same: sameClaude, still: sameClaude },
  agy: {
    name: "Antigravity", boxTaken: agyBoxTaken,
    same: async (pane, target, lifetime, arrived) => {
      const unvisited = agyVisit(pane.pane_id) === undefined;
      const selection = await agySelection(pane.pane_id).catch(() => undefined);
      if (selection === undefined) return null;
      if (selection === null) return false;
      if (target !== undefined) {
        if (agyBinding(pane, selection, lifetime) !== target) return false;
        arrived.agy = agyVisit(pane.pane_id);
        return arrived.agy !== undefined;
      }
      if (arrived.agy === undefined && unvisited && selection.startsWith("unwritten:agy:")
        && agyVisitStore(pane.pane_id) === null && agyOpeningVisit(pane.pane_id) === undefined) {
        arrived.agy = agyVisit(pane.pane_id);
      }
      return arrived.agy !== undefined && agyVisit(pane.pane_id) === arrived.agy;
    },
    // what names the conversation changes as Agy records its first message, while its visit goes on; one that had none begins one
    still: async (pane, _target, _lifetime, arrived) => {
      if (arrived.agy === undefined || await resolveAgyStore(pane).then(() => false, () => true)) return null;
      return agyVisit(pane.pane_id) === arrived.agy || agyOpeningVisit(pane.pane_id) === arrived.agy;
    },
  },
};

/** An agent on the machine of the core this server shows whose messages go through sendToMachineAgent. */
const machineAgent = (pane: Pick<PaneInfo, "agent">): MachineAgent | undefined =>
  hcMachine() !== null && pane.agent != null && Object.hasOwn(AGENTS, pane.agent) ? AGENTS[pane.agent] : undefined;

interface Send {
  readonly writer: () => Writer;
  readonly lifetime: () => string | undefined;
  /** Takes the sender's right to type in the pane as it is now. What it returns throws once that is lost: asked right before the write. */
  readonly lease: () => () => void;
  readonly arrived: Arrived;
  /** the message may have been typed, whatever is answered: it is never typed again by itself */
  readonly uncertain: () => void;
}

/**
 * A message to the Claude Code, Antigravity or Codex of another machine of the core: hc's own send, one call, whose paste and Enter are made
 * where the terminal is. The guarded paste of an agent here (composer.ts) looks at processes and the screen some eighty
 * times, which is no way to send over ssh. hc cannot hold a send to a conversation and calls an agent idle under its menus,
 * so right before the write the machine is asked whether the conversation is still the one the message was written for,
 * and the screen whether the box is empty; and after it, whether the conversation was still that one. One sent while
 * the agent works is queued by the agent itself. False: not such a message, and nothing was done.
 */
export async function sendToMachineAgent(message: Submit, text: string, send: Send): Promise<boolean> {
  if (hcMachine() === null || !plain(message)) return false;
  const paneId = message.pane_id, pane = await paneGet(paneId);
  const agent = machineAgent(pane);
  if (agent === undefined) return false;
  if (message.queue_agent !== undefined && message.queue_agent !== pane.agent) throw targetChanged("queue-agent-mismatch");
  const mayType = send.lease();
  // the queue types a held message with the guarded paste too, and would refuse it as another conversation's
  if (message.delivery === "hold") throw new HerdrError("agent_not_ready", holdMessage(agent.name));
  if (message.delivery === "queue" && pane.agent_status === "working" && !canQueueText(pane.agent ?? null, text)) throw new HerdrError("agent_not_ready", commandMessage(agent.name));
  const command = prepareCommandSend(pane, text);
  if (command?.withheld) { noteSubmitted(paneId, text, command); return true; }
  const target = message.expected_target ?? message.pending_target;
  let refused: unknown, unnamed: unknown, wroteAt: number | null = null;
  const guard = (): boolean => { try { mayType(); wroteAt = performance.now(); return true; } catch (error) { refused = error; return false; } };
  let sureAt = Number.NEGATIVE_INFINITY;
  const confirm = async (): Promise<boolean> => {
    // asked on both sides of a guard that has nothing to ask here: the machine is not asked twice in a row
    if (performance.now() - sureAt < SURE_MS) return true;
    // the conversation last, right before the write: hc itself holds a send while somebody types there, and knows no conversation
    const taken = await agent.boxTaken(paneId).catch(() => new HerdrError("agent_not_ready", MACHINE_SILENT_MESSAGE));
    const conversation = await agent.same(pane, target, send.lifetime(), send.arrived).catch((error: unknown) => { unnamed = error; return false; });
    // a menu can also hide what tells the conversation: it is what there is to close
    refused = unnamed ?? (conversation === false ? targetChanged("machine-agent-changed")
      : taken ?? (conversation === null ? new HerdrError("agent_not_ready", MACHINE_SILENT_MESSAGE) : null));
    if (refused === null) sureAt = performance.now();
    return refused === null;
  };
  const unsure = (why: string): HerdrError => { send.uncertain(); return new HerdrError("submit_changed", why); };
  const sentAt = Date.now(), typed = closeMention(closeBackslash(pane.agent ?? null, text));
  try { await inputController.promptAgent(send.writer(), paneId, typed, guard, confirm); }
  catch (error) {
    if (refused) throw refused;
    // a send dropped after a wait (input_draft) is answered by the core here, while the machine may still type it (hc 0.1.23)
    if (wroteAt === null || (refusedFirstWrite(error) && (error as HerdrError).code !== "input_draft")) throw error;
    // the call ended before it left here; hc's own `cancelled` comes as input_draft
    if (error instanceof HerdrError && error.code === "cancelled") throw new HerdrError("agent_not_ready", MACHINE_SILENT_MESSAGE);
    throw unsure(MACHINE_UNCONFIRMED_MESSAGE);
  }
  const held = wroteAt === null || performance.now() - wroteAt > HELD_MS;
  noteSubmitted(paneId, text, command, sentAt);
  const still = LEAVES.test(text) || await agent.still(pane, target, send.lifetime(), send.arrived);
  if (!still) throw unsure(still === null ? MACHINE_UNCONFIRMED_MESSAGE : MACHINE_SWITCHED_MESSAGE);
  if (held && await agent.recorded?.(paneId, typed, send.arrived) !== true) throw unsure(MACHINE_UNCONFIRMED_MESSAGE);
  return true;
}
