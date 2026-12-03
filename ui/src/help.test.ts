//! Help pop-up content (§13.3, bead log_viewer2-c5h): the pure module must
//! cover the §13.1 registry completely — this parity test is the contract —
//! plus the §6 simple-query grammar and §14 hotkeys.

import { describe, expect, it } from "vitest";
import { CLEAR_COMMANDS, NUMBER_COMMANDS, PATTERN_COMMANDS, SYSTEM_COMMANDS } from "./cmdline";
import { helpContent } from "./help";

const rows = (content: ReturnType<typeof helpContent>) =>
  content.flatMap((s) => s.rows);

describe("helpContent (§13.3, c5h)", () => {
  const content = helpContent();

  it("covers every §13.1 registry command with its own row", () => {
    const codes = rows(content).map((r) => r.code);
    const names = (m: ReadonlyMap<string, unknown>): string[] => [...m.keys()];
    const expected = [
      ...names(PATTERN_COMMANDS),
      ...names(NUMBER_COMMANDS),
      ...names(CLEAR_COMMANDS),
      ...names(SYSTEM_COMMANDS),
    ];
    for (const name of expected) {
      // every registry name must appear in some row's rendered commands
      expect(codes.some((c) => c.includes(`:${name} `) || c === `:${name}`)).toBe(true);
    }
    // and the clears carry no arguments (§13.1: they take none)
    for (const name of names(CLEAR_COMMANDS)) {
      expect(codes.some((c) => c === `:${name}`)).toBe(true);
    }
  });

  it("groups the commands by area with the mock's captions", () => {
    const caps = content.map((s) => s.cap);
    expect(caps).toContain("Filters");
    expect(caps).toContain("Highlights");
    expect(caps).toContain("Pinned");
    expect(caps).toContain("Time ranges");
    expect(caps).toContain("System");
    expect(caps).toContain("Simple query");
    expect(caps).toContain("Hotkeys");
  });

  it("keeps one area per command family: filters in Filters, not in Highlights", () => {
    const codeOf = (cap: string): string[] =>
      rows(content.filter((s) => s.cap === cap)).map((r) => r.code);
    const filters = codeOf("Filters");
    expect(filters.some((c) => c.startsWith(":f "))).toBe(true);
    expect(filters.some((c) => c.startsWith(":fr "))).toBe(true);
    expect(filters.some((c) => c.startsWith(":fs"))).toBe(true);
    const highlights = codeOf("Highlights");
    expect(highlights.some((c) => c.startsWith(":h "))).toBe(true);
    expect(highlights.some((c) => c.startsWith(":hs"))).toBe(true);
    expect(highlights.some((c) => c.startsWith(":hr"))).toBe(true);
  });

  it("the Simple query block names the §6 grammar and shows examples", () => {
    const simple = content.find((s) => s.cap === "Simple query");
    expect(simple).toBeDefined();
    const codes = simple?.rows.map((r) => r.code) ?? [];
    expect(codes.some((c) => c.includes('"error" AND "timeout"'))).toBe(true);
    expect(codes.some((c) => c.includes('NOT "info"'))).toBe(true);
    expect(codes.some((c) => c.includes('("auth" OR "login") AND "failed"'))).toBe(true);
    const sub = simple?.sub ?? "";
    expect(sub).toContain("OR");
    expect(sub).toContain("AND");
    expect(sub).toContain("NOT");
    expect(sub.toLowerCase()).toContain("case-insensitive");
    expect(sub.toLowerCase()).toContain("message");
  });

  it("every row is a (code, description) pair with a non-empty description", () => {
    for (const r of rows(content)) {
      expect(r.code.length).toBeGreaterThan(0);
      expect(r.desc.length).toBeGreaterThan(0);
    }
  });
});
