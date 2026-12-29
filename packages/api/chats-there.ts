import type { Picture } from "../agents/agent.ts";
import type { AskedChat, AskedLeft, Told } from "../protocol/read-file.ts";
import type { Chat, Detail } from "../protocol/v1.ts";
import { OVIS } from "./files-there.ts";
import type { Runtime } from "./runtime.ts";

/** Where no Ovis can answer, the next one asks again after so long. */
export const NONE_MS = 30_000;
/** A chat is a page of JSON, and a picture some MB: more than this is neither. */
const MOST = 64_000_000;

/**
 * What is said on a machine that herdr-core reaches, as the Ovis that runs there reads it. The records stay there: nothing
 * of them is kept here, and only what somebody looks at comes over.
 */
export class ChatsThere {
  #none = 0;
  readonly #asking = new Map<string, Promise<{ status: number; type: string; bytes: Buffer } | null>>();
  constructor(private readonly exec: NonNullable<Runtime["exec"]>) {}

  /** When a machine without an Ovis that can answer is asked again; null where nothing is known to be missing there. */
  get again(): number | null { return Date.now() - this.#none < NONE_MS ? this.#none + NONE_MS : null; }

  /** null where no Ovis there can read it, or it has none. It fails where the machine, or its Ovis, does not answer just now. */
  async read(pane: string, asked: Record<string, string | undefined>): Promise<Chat | null> { return this.#json<Chat>({ pane, query: queryOf(asked) }); }
  async detail(pane: string, entry: string, asked: Record<string, string | undefined>): Promise<Detail | null> { return this.#json<Detail>({ pane, entry, query: queryOf(asked) }); }
  async picture(pane: string, entry: string, n: number, asked: Record<string, string | undefined>): Promise<Picture | null> {
    const got = await this.#ask({ pane, entry, n, query: queryOf(asked) });
    // it becomes one of this origin
    return got?.status === 200 && /^image\/(?:png|jpeg|gif|webp)$/.test(got.type) ? { type: got.type, data: got.bytes.toString("base64") } : null;
  }

  /** The word of the Ovis there, which looks anew each time: an answer to somebody else's question is none, nor is one that does not say it. */
  async hasLeft(pane: string, left: AskedLeft): Promise<boolean> {
    const got = await this.#whole({ pane, query: "", left });
    return got?.status !== 200 || (JSON.parse(got.bytes.toString("utf8")) as { left?: unknown }).left !== false;
  }

  async #json<T>(asked: Omit<AskedChat, "skip">): Promise<T | null> {
    const got = await this.#ask(asked);
    return got?.status === 200 ? JSON.parse(got.bytes.toString("utf8")) as T : null;
  }

  /** Several windows ask for the same at once. */
  #ask(asked: Omit<AskedChat, "skip">): Promise<{ status: number; type: string; bytes: Buffer } | null> {
    const key = JSON.stringify(asked), under = this.#asking.get(key);
    if (under) return under;
    const now = this.#whole(asked).finally(() => this.#asking.delete(key));
    this.#asking.set(key, now);
    return now;
  }

  async #whole(asked: Omit<AskedChat, "skip">): Promise<{ status: number; type: string; bytes: Buffer } | null> {
    if (Date.now() - this.#none < NONE_MS) return null;
    const parts: Buffer[] = [];
    let tag: string | undefined;
    for (let skip = 0; ;) {
      const { code, out, cut } = await this.exec(["/bin/sh", "-c", OVIS, "ovis", "read-chat", ""], JSON.stringify({ ...asked, skip } satisfies AskedChat));
      // there is none, or one that does not know the word
      if (code === 127 || code === 1 || code === 2) { this.#none = Date.now(); return null; }
      const end = out.indexOf("\n");
      if (code !== 0 || cut || end < 0) throw new Error("The Ovis on that machine did not read it");
      const told = JSON.parse(out.toString("utf8", 0, end)) as Told, bytes = out.subarray(end + 1);
      if ("off" in told) { this.#none = Date.now(); return null; }
      if (told.status >= 500) throw new Error("The Ovis on that machine did not read it");
      // each part is of an answer of its own, and the chat may have gone on between two: put together they could still be JSON, that nobody wrote
      if (skip > 0 && (tag === undefined || told.headers["etag"] !== tag)) throw new Error("It was changed just now");
      tag = told.headers["etag"];
      parts.push(bytes);
      skip += bytes.length;
      if (skip > MOST || (told.more && bytes.length === 0)) throw new Error("That is too much");
      if (!told.more) return { status: told.status, type: told.headers["content-type"] ?? "", bytes: Buffer.concat(parts) };
    }
  }
}

const queryOf = (asked: Record<string, string | undefined>): string => new URLSearchParams(Object.entries(asked).filter((one): one is [string, string] => one[1] !== undefined)).toString();
