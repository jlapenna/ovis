import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { fc } from "../protocol/property.test-helpers.ts";
import { codex } from "../agents/codex/agent.ts";
import { inNoTime, pane } from "./talk.fixture.ts";
import { List } from "./list.ts";
import type { Runtime } from "./runtime.ts";

const recorded = (name: string): string => readFileSync(new URL(`../agents/codex/recordings/0.179.0-${name}.ansi`, import.meta.url), "utf8");
const collapsed = recorded("aside"), open = Bun.stripANSI(recorded("aside-open")), idle = recorded("input-idle");
const picked = (at: number, words = "Other"): string => open.replace(/› (?=1\.)/, "  ")
  .replace(new RegExp(`^ {4}${at}\\. `, "m"), `  › ${at}. `).replace("3. Other", `3. ${words}`);

it("queued Codex questions expose an opener for every count and safe native shortcut, never an answer (#8954)", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 32 }), fc.constantFrom(["shift+←", "shift+left"], ["alt+↑", "alt+up"], ["alt+q", "alt+q"]), fc.nat(3600), (count, [hint, key], seconds) => {
    const screen = collapsed.replace("1 question", `${count} question${count === 1 ? "" : "s"}`).replace("shift+←", hint!).replace("18s", `${seconds}s`);
    const question = codex.question!(screen);
    expect(question).toMatchObject({ away: true, write: false });
    if (!question) throw new Error("No opener");
    expect(question.options).toHaveLength(1);
    expect(codex.press!(screen, { options: [question.options[0]!.id], text: null })).toMatchObject({ key, last: true });
    expect(codex.press!(screen, { options: ["1"], text: null })).toBeNull();
    expect(codex.press!(screen, { options: [], text: "train" })).toBeNull();
    expect(codex.press!(screen.replace(`${count} question`, `${count + 1} question`), { options: [question.options[0]!.id], text: null })).toBeNull();
    expect(codex.question!(screen.replace(`${seconds}s`, `${seconds + 1}s`))).toEqual(question);
    expect(codex.question!(Bun.stripANSI(screen))).toBeFalsy();
    expect(codex.question!(screen.replace(hint!, "enter"))).toBe(false);
  }), { examples: [[1, ["shift+←", "shift+left"], 18]] });
});

it("publishes the question entity while Codex is still working, then removes it when the queue disappears", async () => {
  let screen = collapsed;
  const none = (): never => { throw new Error("Only reads"); };
  const runtime: Runtime = {
    kind: "herdr", read: async () => ({ version: "1", workspaces: [], tabs: [], panes: [{ kind: "pane", id: "p", agent: { id: "codex", name: "Codex" }, status: "working", given: null, titled: "Test", terminal: "1", folder: "/none" }], marks: new Map([["p", "1"]]) }),
    state: async () => ({ agent: "codex", status: "working", mark: "1", since: null }), screen: async () => screen,
    running: async () => ({ folder: "/none", session: null, processes: [{ pid: 2 ** 30, argv: ["codex"] }] }),
    history: async () => "", type: none, open: none, change: none, watched: none, seen: none,
  };
  const list = new List(runtime, "desk");
  await list.refresh();
  expect(list.all()).toMatchObject({ entities: expect.arrayContaining([expect.objectContaining({ kind: "question", pane: "p", away: true }), expect.objectContaining({ kind: "pane", id: "p", status: "working" })]) });
  screen = idle;
  await list.refresh();
  expect(list.all()).toMatchObject({ entities: expect.not.arrayContaining([expect.objectContaining({ kind: "question" })]) });
});

it("opens the queued question through the active answer API, then answers a separate card", async () => {
  await inNoTime(async () => {
    const shown = [collapsed, open, picked(2), idle], f = pane("codex", after => shown[after] ?? idle, () => ({ status: "working" }));
    const before = await f.asked();
    expect(await f.answer(null, { options: ["open-1-shift+left"] })).toBe("delivered");
    expect(f.typed).toEqual([{ key: "shift+left" }]);
    expect(await f.asked()).not.toBe(before);
    expect((await f.talk.answer("p", { request: "old", question: before, options: ["open-1-shift+left"], text: null })).result).toBe("gone");
    expect(f.typed).toHaveLength(1);
    expect(await f.answer(null, { options: ["2"] })).toBe("delivered");
    expect(f.typed).toEqual([{ key: "shift+left" }, { key: "down" }, { key: "enter" }]);
  });
});

it("types an own answer only into the open question's Other row, then verifies it before Enter", async () => {
  await inNoTime(async () => {
    const shown = [open, picked(2), picked(3), picked(3, "my own answer"), idle], f = pane("codex", after => shown[after] ?? idle, () => ({ status: "working" }));
    expect(await f.answer("my own answer")).toBe("delivered");
    expect(f.typed).toEqual([{ key: "down" }, { key: "down" }, { text: "my own answer" }, { key: "enter" }]);
  });
});

it("does not overwrite another answer or send Enter after the queued question closes during a paste", async () => {
  await inNoTime(async () => {
    const before = picked(3), f = pane("codex", after => after ? idle : before, () => ({ status: "working" }));
    expect(await f.answer("my own answer")).toBe("unclear");
    expect(f.typed).toEqual([{ text: "my own answer" }]);
    expect(codex.press!(picked(3, "somebody else's draft"), { options: [], text: "my own answer" })).toBeNull();
  });
});

it("offers and answers a free-form queued question with no choices", async () => {
  const screen = open.replace(/  › 1\.[^]*?\n \n  enter/, "  Type your answer\n \n  enter");
  expect(codex.question!(screen)).toMatchObject({ text: "Which page do you like better?", options: [], write: true });
  await inNoTime(async () => {
    const shown = [screen, screen.replace("Type your answer", "the photo page"), idle], f = pane("codex", after => shown[after] ?? idle, () => ({ status: "working" }));
    expect(await f.answer("the photo page")).toBe("delivered");
    expect(f.typed).toEqual([{ text: "the photo page" }, { key: "enter" }]);
  });
});
