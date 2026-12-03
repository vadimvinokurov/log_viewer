//! Help pop-up content for the "?" button beside the command line
//! (FUNCTIONAL_SPEC §13.3, bead log_viewer2-c5h; approved mock — UI_DESIGN
//! §3 "Help pop-up"). Pure data: every §13.1 registry command on its own
//! row, grouped by area (mock 2026-12-03), the §6 simple-query grammar with
//! examples, and the §14 hotkeys. The registries are imported from
//! cmdline.ts; helpContent() runs a coverage guard so a registry command
//! that has no help row fails here, not in review — the parity test in
//! help.test.ts is the static pin, and headless.ts serves this content
//! through window.__headless.help().

import {
  CLEAR_COMMANDS,
  NUMBER_COMMANDS,
  PATTERN_COMMANDS,
  SYSTEM_COMMANDS,
} from "./cmdline";

export interface HelpRow {
  /** The rendered code/keys chip, e.g. `:f "timeout"` or `Ctrl+B`. */
  code: string;
  /** The muted description. */
  desc: string;
}

export interface HelpSection {
  cap: string;
  /** An optional muted line under the caption (the §6 grammar note). */
  sub?: string;
  rows: HelpRow[];
}

export interface HelpSections extends ReadonlyArray<HelpSection> {}

/** The rendered chips for the pattern commands (§13.1's pattern arg). */
const PATTERN_CHIPS: ReadonlyMap<string, string> = new Map([
  ["f", ':f "timeout"'],
  ["fr", ':fr "err\\d+$"'],
  ["fs", ':fs ("au" OR "lo")'],
  ["h", ':h "GET /v1"'],
  ["hr", ':hr "\\d+ms$"'],
  ["hs", ':hs "error" AND NOT "ok"'],
  ["p", ':p "retry"'],
  ["pr", ':pr "retry \\d/5"'],
  ["ps", ':ps "retry" AND NOT "ok"'],
  ["t", ":t 10:00–11:05"],
]);

/** The number-command chips, keyed exactly like NUMBER_COMMANDS. */
const NUMBER_CHIPS: ReadonlyMap<string, string> = new Map([
  ["fn", ":fn 12034"],
  ["hn", ":hn 512"],
  ["pn", ":pn 512"],
]);

const AREA_LABEL: ReadonlyMap<string, string> = new Map([
  ["filters", "Filters"],
  ["highlights", "Highlights"],
  ["pins", "Pinned"],
  ["time", "Time ranges"],
  ["clear-filters", "filters"],
  ["clear-highlights", "highlights"],
  ["clear-pins", "pins"],
  ["clear-time", "time ranges"],
]);

/** Builds the §13.3 content; ends with the coverage guard. */
export function helpContent(): HelpSections {
  const sections: HelpSection[] = [
    {
      cap: "Filters",
      rows: [
        ...patternRows(["f", "fr", "fs"]),
        numberRow("fn", "filter to a single line number"),
        clearRow("rmf"),
      ],
    },
    {
      cap: "Highlights",
      rows: [
        ...patternRows(["h", "hr", "hs"]),
        numberRow("hn", "highlight a single line number"),
        clearRow("rmh"),
      ],
    },
    {
      cap: "Pinned",
      rows: [
        ...patternRows(["p", "pr", "ps"]),
        numberRow("pn", "pin a single line number"),
        clearRow("rmp"),
      ],
    },
    {
      cap: "Time ranges",
      rows: [...patternRows(["t"]), clearRow("rmt")],
    },
    {
      cap: "System",
      rows: [...SYSTEM_COMMANDS.keys()].map((name) => ({
        code: `:${name}`,
        desc: "run the manual update check",
      })),
    },
    {
      cap: "Simple query",
      sub: "matched against the Message field · OR < AND < NOT · case-insensitive",
      rows: [
        { code: '"error" AND "timeout"', desc: "both substrings must hit the message" },
        { code: 'NOT "info"', desc: 'rows containing "info" are excluded' },
        { code: '("auth" OR "login") AND "failed"', desc: "parentheses group" },
      ],
    },
    {
      cap: "Hotkeys",
      rows: [
        { code: ":", desc: "focus the command line from the table" },
        { code: "Enter", desc: "submit · Esc clears the field" },
        { code: "↑ ↓", desc: "recall the command history" },
        { code: "Ctrl+B", desc: "hide / show the Categories panel" },
        { code: "Ctrl+F", desc: "find bar · Esc closes it" },
      ],
    },
  ];

  // Coverage guard (§13.3): a registry command without a help row means this
  // module went stale against §13.1 — fail loudly instead of shipping a help
  // panel that hides a command.
  const missing: string[] = [];
  for (const name of PATTERN_COMMANDS.keys()) {
    if (!sections.some((s) => s.rows.some((r) => r.code.startsWith(`:${name} `)))) {
      missing.push(name);
    }
  }
  for (const name of NUMBER_COMMANDS.keys()) {
    if (!NUMBER_CHIPS.has(name) || !sections.some((s) => s.rows.some((r) => r.code.startsWith(`:${name} `)))) {
      missing.push(name);
    }
  }
  for (const name of CLEAR_COMMANDS.keys()) {
    if (!sections.some((s) => s.rows.some((r) => r.code === `:${name}`))) {
      missing.push(name);
    }
  }
  for (const name of SYSTEM_COMMANDS.keys()) {
    if (!sections.some((s) => s.rows.some((r) => r.code === `:${name}`))) {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new Error(`help content misses registry commands: ${missing.join(", ")}`);
  }

  return sections;
}

function patternRows(names: readonly string[]): HelpRow[] {
  return names.map((name) => {
    const spec = PATTERN_COMMANDS.get(name) as
      | { area: string; mode: string }
      | undefined;
    if (!spec) {
      throw new Error(`help: unknown pattern command :${name}`);
    }
    const chip = PATTERN_CHIPS.get(name);
    if (!chip) {
      throw new Error(`help: no chip for :${name}`);
    }
    const label = AREA_LABEL.get(spec.area) ?? spec.area;
    const desc =
      spec.mode === "plain"
        ? `${label} · plain substring`
        : spec.mode === "regex"
          ? `${label} · regex`
          : spec.mode === "simple"
            ? `${label} · simple query (see Simple query)`
            : `${label} · the operand goes to the engine verbatim`;
    return { code: chip, desc };
  });
}

function numberRow(name: string, desc: string): HelpRow {
  const chip = NUMBER_CHIPS.get(name);
  if (!chip) {
    throw new Error(`help: no chip for :${name}`);
  }
  return { code: chip, desc };
}

function clearRow(name: string): HelpRow {
  const area = CLEAR_COMMANDS.get(name);
  if (!area) {
    throw new Error(`help: unknown clear command :${name}`);
  }
  const label = AREA_LABEL.get(`clear-${area}`) ?? String(area);
  return { code: `:${name}`, desc: `clear all ${label}` };
}
