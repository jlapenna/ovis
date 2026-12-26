import { expect, it } from "bun:test";
import { agyBoxOnScreen } from "./agy-input.ts";

const RULE = `\u001b[38;2;65;72;104m${"─".repeat(60)}\u001b[0m`, MARK = "\u001b[38;2;122;162;247m>\u001b[0m";
const screen = (box: string[], under: string[] = []) => ["  Done.", RULE, ...box, RULE, ...under].join("\n");

it("tells an empty box from a draft, with or without a status row under it (Agy 1.6.4)", () => {
  for (const under of [[], ["  ? for shortcuts                                Gemini 4 Neon · high"], ["esc to cancel"], ["", ""]]) {
    expect(agyBoxOnScreen(screen([MARK], under))).toBe("empty");
    expect(agyBoxOnScreen(screen([`${MARK} half a thought`], under))).toBe("draft");
    expect(agyBoxOnScreen(screen([`${MARK} one`, "  two"], under))).toBe("draft");
  }
});

it("takes the mode hint for no draft by its color alone", () => {
  const hint = "Accept-edits mode: file edits auto-approved (shift+tab to cycle)";
  expect(agyBoxOnScreen(screen([`${MARK} \u001b[38;2;126;134;173m${hint}\u001b[0m`]))).toBe("empty");
  expect(agyBoxOnScreen(screen([`${MARK} ${hint}`]))).toBe("draft");
});

it("finds no box under a menu, a list or a question, or once Agy has gone", () => {
  expect(agyBoxOnScreen(screen([`${MARK} /`], ["> /add-dir    Add a directory", "  /agents     Inspect subagents", "  ↑/↓ Navigate · enter Select"]))).toBeNull();
  expect(agyBoxOnScreen(["  Claude Opus 5.5", "  Effort  ◂ ●━━━○ ▸", "Keyboard: ↑/↓ Navigate  enter Select  esc Go Back"].join("\n"))).toBeNull();
  expect(agyBoxOnScreen(screen([MARK], ["lab@desk:~$ "]))).toBeNull();
});
