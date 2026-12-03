import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { HelpPop } from "./HelpPop.tsx";
import { helpContent } from "./help";

afterEach(cleanup);

describe("HelpPop (§13.3, c5h)", () => {
  it("renders the '?' button and the pop-up with the full content", () => {
    const { container } = render(createElement(HelpPop));
    const btn = container.querySelector(".help-btn");
    expect(btn?.textContent).toBe("?");
    expect(btn?.getAttribute("aria-label")).toBe("Command help");
    const pop = container.querySelector(".help-pop");
    expect(pop?.getAttribute("role")).toBe("region");
    // every section caption of the reference lands in the markup
    const caps = Array.from(pop?.querySelectorAll(".help-cap") ?? [])
      .map((el) => el.textContent)
      .join("\n");
    for (const section of helpContent()) {
      expect(caps).toContain(section.cap);
    }
    // every row has its code chip and description
    const rowCodes = Array.from(pop?.querySelectorAll(".help-row code") ?? []).map(
      (el) => el.textContent,
    );
    expect(rowCodes).toContain(':f "timeout"');
    expect(rowCodes).toContain(":rmf");
    expect(rowCodes).toContain(":check-updates");
    const descs = Array.from(pop?.querySelectorAll(".help-row span") ?? []);
    for (const d of descs) {
      expect(d.textContent?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("lays out the command areas as two columns, Simple query and Hotkeys full-width", () => {
    const { container } = render(createElement(HelpPop));
    const grid = container.querySelector(".help-grid");
    expect(grid).not.toBeNull();
    const cols = grid?.querySelectorAll(":scope > div") ?? [];
    expect(cols.length).toBe(2);
    const col1 = cols[0]?.querySelector(".help-cap")?.textContent;
    const col2 = cols[1]?.querySelector(".help-cap")?.textContent;
    expect(col1).toBe("Filters");
    expect(col2).toBe("Highlights");
    // Simple query and Hotkeys live in the full-width footer bands
    const feet = container.querySelectorAll(".help-foot");
    expect(feet.length).toBe(2);
    const footCaps = Array.from(feet ?? [])
      .map((el) => el.querySelector(".help-cap")?.textContent)
      .join(",");
    expect(footCaps).toBe("Simple query,Hotkeys");
  });
});
