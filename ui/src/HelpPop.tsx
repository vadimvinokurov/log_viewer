//! The "?" help pop-up beside the command line (§13.3, bead log_viewer2-c5h).
//! Presentational: the content is help.ts (static, registry-parity-pinned),
//! visibility is pure CSS hover/focus-within on .help-wrap.

import { Fragment } from "react";
import type { ReactElement } from "react";
import { helpContent } from "./help";

export function HelpPop(): ReactElement {
  const sections = helpContent();
  // mock 2026-12-03: the command areas sit in two balanced columns; the
  // Simple query block and the hotkeys run full-width below the divider.
  const commandSections = sections.filter((s) => s.cap !== "Simple query" && s.cap !== "Hotkeys");
  const left = commandSections.filter((s) => s.cap === "Filters" || s.cap === "Pinned");
  const right = commandSections.filter((s) => s.cap !== "Filters" && s.cap !== "Pinned");
  const simple = sections.find((s) => s.cap === "Simple query");
  const hotkeys = sections.find((s) => s.cap === "Hotkeys");

  const renderSection = (s: (typeof sections)[number]): ReactElement => (
    <Fragment key={s.cap}>
      <div className="help-cap">{s.cap}</div>
      {s.sub && <div className="help-sub">{s.sub}</div>}
      {s.rows.map((r, i) => (
        <div className="help-row" key={`${r.code}#${i}`}>
          <code className={r.code.length > 22 ? "wide" : undefined}>{r.code}</code>
          <span>{r.desc}</span>
        </div>
      ))}
    </Fragment>
  );

  return (
    <span className="help-wrap">
      <span
        className="help-btn"
        role="button"
        tabIndex={0}
        aria-label="Command help"
      >
        ?
      </span>
      <div className="help-pop" role="region" aria-label="Command help">
        <div className="help-grid">
          <div>{left.map(renderSection)}</div>
          <div>{right.map(renderSection)}</div>
        </div>
        {simple && <div className="help-foot">{renderSection(simple)}</div>}
        {hotkeys && (
          <div className="help-foot" style={{ marginTop: 0 }}>
            {renderSection(hotkeys)}
          </div>
        )}
      </div>
    </span>
  );
}

