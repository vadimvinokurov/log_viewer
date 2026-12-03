import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { CategoriesTab, type CategoriesTabProps } from "./CategoriesTab.tsx";
import { buildTree } from "./categories";

afterEach(cleanup);

const FLAT = [
  { path: "app/main/db" },
  { path: "app/main/api" },
  { path: "unstable/pool" },
  { path: "db/pool" },
  { path: "uncategorized" },
];

/** The engine's default whitelist: every observed path and every prefix. */
function allEnabled(): string[] {
  const out = new Set<string>();
  for (const { path } of FLAT) {
    const segments = path.split("/");
    for (let i = 1; i <= segments.length; i++) {
      out.add(segments.slice(0, i).join("/"));
    }
  }
  return [...out].sort();
}

const EVERYTHING = [
  "", // the synthetic root keeps the top level rendered (state contract)
  "app", "app/main", "app/main/api", "app/main/db",
  "db", "db/pool",
  "uncategorized",
  "unstable", "unstable/pool",
];

function baseProps(overrides: Partial<CategoriesTabProps> = {}): CategoriesTabProps {
  return {
    tree: buildTree(FLAT),
    enabled: allEnabled(),
    search: "",
    expanded: EVERYTHING,
    onToggle: vi.fn(),
    onToggleAll: vi.fn(),
    onSearch: vi.fn(),
    onExpandAll: vi.fn(),
    onToggleExpand: vi.fn(),
    ...overrides,
  };
}

describe("CategoriesTab (rhl.2, §10; Show all / Hide all toolbar — rev. 2026-12-03)", () => {
  it("renders no All row: the tree rows come first in build order, no counts", () => {
    const { container } = render(createElement(CategoriesTab, baseProps()));
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".tree .row"));
    expect(rows.map((el) => el.getAttribute("data-path"))).toEqual([
      "app", "app/main", "app/main/api", "app/main/db",
      "db", "db/pool",
      "uncategorized",
      "unstable", "unstable/pool",
    ]);
    expect(container.querySelectorAll(".tree .row .ct")).toHaveLength(0);
    expect(container.querySelector('.tree .row[data-path=""]')).toBeNull();
  });

  it("the toolbar sits between the search field and the tree: Show all, Hide all, fold", () => {
    const { container } = render(createElement(CategoriesTab, baseProps()));
    const toolbar = container.querySelector<HTMLElement>(".tree-toolbar");
    expect(toolbar).not.toBeNull();
    // DOM order inside the sidebar column: search → toolbar → tree
    const search = container.querySelector<HTMLElement>(".tree-search");
    const tree = container.querySelector<HTMLElement>(".tree");
    expect(search?.nextElementSibling).toBe(toolbar);
    expect(toolbar?.nextElementSibling).toBe(tree);
    // the fold moved out of the search row into the toolbar
    expect(search?.querySelector(".fold")).toBeNull();
    const buttons = Array.from(toolbar?.querySelectorAll<HTMLElement>(".bar-btn") ?? []);
    expect(buttons.map((el) => el.textContent)).toEqual(["Show all", "Hide all"]);
    expect(toolbar?.querySelector(".fold")).not.toBeNull();
  });

  it("Show all / Hide all fire onToggleAll(true/false) — same handler the All checkbox used", () => {
    const props = baseProps();
    const { container } = render(createElement(CategoriesTab, props));
    const toolbar = container.querySelector(".tree-toolbar") ?? container;
    const [show, hide] = Array.from(toolbar.querySelectorAll<HTMLElement>(".bar-btn"));
    fireEvent.click(show);
    expect(props.onToggleAll).toHaveBeenCalledTimes(1);
    expect(props.onToggleAll).toHaveBeenLastCalledWith(true);
    fireEvent.click(hide);
    expect(props.onToggleAll).toHaveBeenLastCalledWith(false);
    // the buttons react to their label, not to any checkbox state: Show all
    // is clickable again right after Hide all
    fireEvent.click(show);
    expect(props.onToggleAll).toHaveBeenLastCalledWith(true);
  });

  it("an empty tree (no categories) still renders the toolbar and no rows", () => {
    const { container } = render(
      createElement(CategoriesTab, baseProps({ tree: buildTree([]), expanded: [] })),
    );
    expect(container.querySelector(".tree-toolbar")).not.toBeNull();
    expect(container.querySelectorAll(".tree .row")).toHaveLength(0);
  });

  it("full whitelist: every checkbox is on, no row is dimmed", () => {
    const { container } = render(createElement(CategoriesTab, baseProps()));
    const all = Array.from(container.querySelectorAll<HTMLElement>(".tree .row .cb"));
    expect(all.every((el) => el.classList.contains("on"))).toBe(true);
    expect(container.querySelectorAll(".row.off")).toHaveLength(0);
  });

  it("checkboxes are native inputs (mock 1d80977): checked lives on the element", () => {
    const { container } = render(createElement(CategoriesTab, baseProps()));
    const on = container.querySelector<HTMLInputElement>('[data-path="app/main/db"] .cb');
    expect(on?.tagName).toBe("INPUT");
    expect(on?.type).toBe("checkbox");
    expect(on?.checked).toBe(true);
  });

  it("the partially-whitelisted parent sets the native indeterminate state", () => {
    const { container } = render(
      createElement(CategoriesTab, baseProps({ enabled: ["app", "app/main", "app/main/db"] })),
    );
    const part = container.querySelector<HTMLInputElement>('[data-path="app"] .cb');
    expect(part?.indeterminate).toBe(true);
    const plain = container.querySelector<HTMLInputElement>('[data-path="app/main/db"] .cb');
    expect(plain?.indeterminate).toBe(false);
    const off = container.querySelector<HTMLInputElement>('[data-path="uncategorized"] .cb');
    expect(off?.checked).toBe(false);
  });

  it("tri-state: present parent with an unchecked child renders part", () => {
    const { container } = render(
      createElement(CategoriesTab, baseProps({ enabled: ["app", "app/main", "app/main/db"] })),
    );
    const check = (path: string): string[] => {
      const el = container.querySelector<HTMLElement>(`[data-path="${path}"] .cb`);
      return ["on", "part", "off"].filter((c) => el?.classList.contains(c));
    };
    expect(check("app")).toEqual(["part"]);
    expect(check("app/main")).toEqual(["part"]);
    expect(check("app/main/db")).toEqual(["on"]);
    // disabled categories dim with their whole subtree (§10); the off state
    // lives on the row (design: .row.off), the checkbox goes plain.
    const offRow = container.querySelector<HTMLElement>('[data-path="uncategorized"]');
    expect(offRow?.classList.contains("off")).toBe(true);
    expect(
      Array.from(offRow?.querySelector(".cb")?.classList ?? []).includes("on"),
    ).toBe(false);
    const dimmed = container.querySelectorAll(".row.off").length;
    expect(dimmed).toBeGreaterThan(0);
  });

  it("clicking a node checkbox toggles: on -> off, off -> on", () => {
    const props = baseProps();
    const { container } = render(createElement(CategoriesTab, props));
    fireEvent.click(container.querySelector('[data-path="db/pool"] .cb') ?? container);
    expect(props.onToggle).toHaveBeenCalledWith("db/pool", false);
    // an off node toggles back to on
    const offProps = baseProps({ enabled: ["app", "app/main", "app/main/db"] });
    const { container: offTree } = render(createElement(CategoriesTab, offProps));
    fireEvent.click(
      offTree.querySelector('[data-path="uncategorized"] .cb') ?? offTree,
    );
    expect(offProps.onToggle).toHaveBeenCalledWith("uncategorized", true);
  });

  it("the twisty toggles one node's expansion; leaves render no twisty mark", () => {
    const props = baseProps({ expanded: ["", "app"] });
    const { container } = render(createElement(CategoriesTab, props));
    const collapsed = container.querySelector<HTMLElement>(
      '[data-path="db"] .tw',
    );
    expect(collapsed?.textContent).toBe("▸");
    fireEvent.click(collapsed ?? container);
    expect(props.onToggleExpand).toHaveBeenCalledWith("db");
    const expanded = container.querySelector<HTMLElement>('[data-path="app"] .tw');
    expect(expanded?.textContent).toBe("▾");
    const leaf = container.querySelector<HTMLElement>(
      '[data-path="uncategorized"] .tw',
    )?.textContent;
    expect(leaf).toBe("");
    // leaf twisty is not clickable
    fireEvent.click(container.querySelector('[data-path="uncategorized"] .tw') ?? container);
    expect(props.onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it("a collapsed parent hides its children; the root-open state keeps the top level visible", () => {
    // the load default: root expanded, top-level roots expanded, inner collapsed
    const { container } = render(
      createElement(CategoriesTab, baseProps({ expanded: ["", "app", "app/main"] })),
    );
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".tree .row"));
    const paths = rows.map((el) => el.getAttribute("data-path"));
    expect(paths).toContain("app");
    expect(paths).toContain("app/main");
    expect(paths).toContain("app/main/api");
    expect(paths).not.toContain("unstable/pool");

    // collapse-all leaves expanded [""] — the top level stays visible
    // (collapsed), deeper rows are hidden
    const { container: collapsed } = render(
      createElement(CategoriesTab, baseProps({ expanded: [""] })),
    );
    const topOnly = Array.from(
      collapsed.querySelectorAll<HTMLElement>(".tree .row"),
    ).map((el) => el.getAttribute("data-path"));
    expect(topOnly).toEqual(["app", "db", "uncategorized", "unstable"]);

    // the synthetic root closed (reachable only through headless state):
    // nothing renders
    const { container: rootClosed } = render(
      createElement(CategoriesTab, baseProps({ expanded: [] })),
    );
    expect(rootClosed.querySelectorAll(".tree .row")).toHaveLength(0);
  });

  it("search filters visible nodes and expands every branch while active", () => {
    const { container } = render(
      createElement(CategoriesTab, baseProps({ search: "pool", expanded: [] })),
    );
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".tree .row"));
    const paths = rows.map((el) => el.getAttribute("data-path"));
    // matching branches stay linked to the root; fully expanded while the
    // search is on (§10)
    expect(paths).toEqual(["db", "db/pool", "unstable", "unstable/pool"]);
    expect(container.querySelector<HTMLInputElement>("input")?.value).toBe("pool");
  });

  it("search input and expand/collapse-all button wire their callbacks", () => {
    const props = baseProps({ expanded: [] });
    const { container } = render(createElement(CategoriesTab, props));
    const input = container.querySelector<HTMLInputElement>("input");
    if (input) fireEvent.change(input, { target: { value: "db" } });
    expect(props.onSearch).toHaveBeenCalledWith("db");
    const fold = container.querySelector<HTMLElement>(".fold");
    expect(fold?.getAttribute("aria-label")).toBe("Expand all");
    // native chevron glyph (2026-11-25 mock decision), not a text triangle
    expect(fold?.querySelector("svg")).not.toBeNull();
    // collapsed state: the chevron points down — the click will expand
    // (disclosure convention, owner 2026-12-03 "наоборот")
    expect(fold?.querySelector("svg")?.style.transform).toBe("");
    fireEvent.click(fold ?? container);
    expect(props.onExpandAll).toHaveBeenCalledWith(true);

    const folded = baseProps({
      expanded: [
        "", "app", "app/main", "app/main/api", "app/main/db",
        "db", "db/pool", "uncategorized", "unstable", "unstable/pool",
      ],
    });
    const { container: c2 } = render(createElement(CategoriesTab, folded));
    const fold2 = c2.querySelector<HTMLElement>(".fold");
    expect(fold2?.getAttribute("aria-label")).toBe("Collapse all");
    // expanded state: chevron flipped up (the click will collapse)
    expect(fold2?.querySelector("svg")?.style.transform).toBe("rotate(180deg)");
    fireEvent.click(fold2 ?? c2);
    expect(folded.onExpandAll).toHaveBeenCalledWith(false);
  });
});
