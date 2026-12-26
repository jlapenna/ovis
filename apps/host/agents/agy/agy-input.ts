import { screenFromAnsi } from "../../../../packages/protocol/input-row.ts";
import { agyInputBox, isCustomAgyStatusRow } from "../../dialogs/agy.ts";
import { paneRead } from "../../herdr/client.ts";
import { promptBoxEmpty, promptBoxHintOnly } from "../common/start-screen.ts";

/** Agy can show a muted mode hint in an empty editor. Read colors last because
 * typing the hint's own words changes its color while leaving the text unchanged. */
export async function agyInputEmpty(paneId: string, initial?: string): Promise<boolean | null> {
  try {
    const live = async () => (await paneRead({ paneId, source: "detection", format: "text" })).text;
    const screen = initial ?? await live();
    const empty = promptBoxEmpty(screen, ">", "", isCustomAgyStatusRow);
    if (empty !== false) return empty;
    // Grey alone cannot rule out a folded paste. Match the mode row inside the live box.
    const hint = /^[ \t]*> ((?:Auto|Accept-edits|Plan|Best-of-N) mode: .+(?:\n  \S.*)?)$/mu.exec(screen)?.[1]?.trimEnd();
    if (!hint || promptBoxEmpty(screen, ">", hint, isCustomAgyStatusRow) !== true) return false;
    if (await live() !== screen) return false;
    const ansi = (await paneRead({ paneId, source: "visible", format: "ansi" })).text;
    return promptBoxHintOnly(screen, ansi, ">");
  } catch { return false; }
}

/**
 * What Agy's input box holds, from one coloured read of the screen: for an Agy on another machine, where each look costs a
 * round trip. Its mode hint is told from the same words typed by its color, as what is typed has none (Agy 1.6.4). Null:
 * no input box, as under a menu or a question.
 */
export function agyBoxOnScreen(ansi: string): "empty" | "draft" | null {
  const { rows } = screenFromAnsi(ansi);
  const box = agyInputBox(rows.map((row) => row.text));
  if (box === null) return null;
  const held = rows.slice(box.from, box.to).filter((row) => row.text.trim() !== "");
  if (held.length === 1 && held[0]!.text.trim() === ">") return "empty";
  const hint = /^\s*> (?:Auto|Accept-edits|Plan|Best-of-N) mode: \S/u.test(held[0]!.text) && held.length <= 2
    && held.every((row, at) => row.cells.slice(at === 0 ? row.text.indexOf(">") + 1 : 0).every((cell) => !cell.char.trim() || (!cell.fgDefault || cell.dim)));
  return hint ? "empty" : "draft";
}
