import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fc } from "../../../packages/protocol/property.test-helpers.ts";
import { codexAnswer, codexCard, supportsCodexServer } from "./codex-server-wire.ts";

it("accepts the measured Codex 0.180.0 release and its server's suffixes, while refusing newer releases", () => {
  fc.assert(fc.property(fc.nat({ max: 10_000 }), (suffix) => {
    for (const version of ["0.180.0", `0.180.0-alpha.${suffix}`, `0.180.0+vendor.${suffix}`]) {
      expect(supportsCodexServer(version)).toBe(true);
    }
    expect(supportsCodexServer(`0.180.${suffix + 1}`)).toBe(false);
    expect(supportsCodexServer(`0.${181 + suffix}.0`)).toBe(false);
  }));
});

it("reads and answers the command approval recorded from Codex 0.180.0", () => {
  const { method, params } = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/codex-app-server-approval-0.180.0.json"), "utf8"));
  expect(codexCard(method, params)).toEqual({ command: "touch send-conformance-approval-probe", description: "The probe file goes outside the sandbox.\nin /home/user/work", dialog: "command" });
  expect(codexAnswer(method, params, "allow")).toEqual({ decision: "accept" });
  expect(codexAnswer(method, params, "deny")).toEqual({ decision: "cancel" });
});
