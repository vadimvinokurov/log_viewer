//! Categories tab of the side panel (FUNCTIONAL_SPEC §10, bead rhl.2;
//! toolbar rev. 2026-12-03): the Show all / Hide all buttons replace the old
//! All-checkbox row — the mass toggle lives on the toolbar under the search
//! input (UI_DESIGN §2a) — plus the expand/collapse fold button and a tree
//! of checkboxes with a search input (matching branches fully expanded while
//! active). Presentational: the decisions live in ui/src/categories.ts — the
//! tri-state derives from the engine whitelist on every render, it is never
//! stored.

import type { ReactElement, ReactNode } from "react";
import { nodeCheck, visibleUnderSearch, type CheckState, type UiCategoryNode } from "./categories";

export interface CategoriesTabProps {
  /** The loaded file's tree (buildTree over the flat load result). */
  tree: UiCategoryNode;
  /** The snapshot's categories_enabled whitelist (raw order kept). */
  enabled: readonly string[];
  /** §10 tree search; "" = no search active. */
  search: string;
  /** Expanded node paths (panel slice); the synthetic root "" keeps the
   *  top level rendered (collapse-all installs [""], spec §10). */
  expanded: readonly string[];
  /** Node checkbox flipped; `on` is the checkbox's new state. */
  onToggle(path: string, on: boolean): void;
  /** Show all / Hide all: mass toggle over every category. */
  onToggleAll(on: boolean): void;
  /** Search input changed. */
  onSearch(query: string): void;
  /** Fold button: expand-all / collapse-all-except-roots (§10 action 5). */
  onExpandAll(expand: boolean): void;
  /** A node's twisty flipped. */
  onToggleExpand(path: string): void;
}

function treePaths(node: UiCategoryNode): string[] {
  const paths: string[] = [];
  const collect = (n: UiCategoryNode): void => {
    paths.push(n.path);
    for (const child of n.children) {
      collect(child);
    }
  };
  for (const child of node.children) {
    collect(child);
  }
  return paths;
}

function checkbox(check: CheckState, onClick: () => void): ReactElement {
  const cls = check === "off" ? "cb" : check === "partial" ? "cb part" : "cb on";
  return (
    <input
      type="checkbox"
      className={cls}
      title={check}
      checked={check === "on"}
      /* readOnly: the checkbox is state-derived, never internally mutable —
         clicks flow through onToggle (mock 1d80977: native checkboxes). */
      readOnly
      /* native indeterminate mark for the partially-enabled parents; the
         className keeps "part" so tests keep the class-based API. */
      ref={(el) => {
        if (el) {
          el.indeterminate = check === "partial";
        }
      }}
      onClick={onClick}
    />
  );
}

/** The matched substring renders bold-accent like the UI_DESIGN search
 *  frame (<b>db</b>/pool); a name matched via a descendant renders plain. */
function nameLabel(name: string, search: string): ReactNode {
  if (search === "") {
    return name;
  }
  const index = name.toLowerCase().indexOf(search.toLowerCase());
  if (index === -1) {
    return name;
  }
  return (
    <>
      {name.slice(0, index)}
      <b>{name.slice(index, index + search.length)}</b>
      {name.slice(index + search.length)}
    </>
  );
}

export function CategoriesTab(props: CategoriesTabProps): ReactElement {
  const {
    tree,
    enabled,
    search,
    expanded,
    onToggle,
    onToggleAll,
    onSearch,
    onExpandAll,
    onToggleExpand,
  } = props;

  // §10: a node is visible when it matches or has a matching descendant;
  // empty query = no search active (everything shows).
  const visible = search === "" ? null : visibleUnderSearch(tree, search);
  const expandedSet = new Set(expanded);
  // §10: while the search is active, the tree expands fully.
  const isOpen = (path: string): boolean => (search === "" ? expandedSet.has(path) : true);

  const paths = treePaths(tree);
  // The synthetic root gates the top level (2026-12-03, the All row is gone):
  // collapse-all installs [""], so the top-level rows stay visible while
  // everything below them collapses.
  const hasTopLevel = tree.children.length > 0;
  const allOpen = hasTopLevel && isOpen("");
  const everythingExpanded =
    paths.length > 0 &&
    paths.every((p) => isOpen(p)) &&
    (hasTopLevel ? allOpen : true);

  const renderNodes = (nodes: readonly UiCategoryNode[], depth: number): ReactElement[] =>
    nodes.flatMap((node) => {
      if (visible !== null && !visible.has(node.path)) {
        return [];
      }
      const check = nodeCheck(enabled, node);
      const hasChildren = node.children.length > 0;
      const expandedHere = hasChildren && isOpen(node.path);
      const row = (
        <div
          key={node.path}
          className={`row${check === "off" ? " off" : ""}`}
          data-path={node.path}
          style={{ paddingLeft: 12 + depth * 14 }}
        >
          <span
            className="tw"
            style={{ cursor: hasChildren ? "pointer" : "default" }}
            onClick={hasChildren ? () => onToggleExpand(node.path) : undefined}
          >
            {/* leaves render no twisty mark (owner, 2026-11-25): an empty
                16px .tw keeps the checkbox column aligned */}
            {hasChildren ? (expandedHere ? "▾" : "▸") : ""}
          </span>
          {checkbox(check, () => onToggle(node.path, check !== "on"))}
          <span className="nm">{nameLabel(node.name, search)}</span>
        </div>
      );
      return expandedHere ? [row, ...renderNodes(node.children, depth + 1)] : [row];
    });

  return (
    <>
      <div className="tree-search">
        <input
          type="text"
          placeholder="Filter tree"
          aria-label="Filter tree"
          value={search}
          onChange={(e) => onSearch(e.target.value)}
        />
      </div>
      {/* Show all / Hide all toolbar (2026-12-03 mock 9b9ca53, UI_DESIGN
          §2a): the mass toggle the All checkbox used to carry, styled like
          the Save FHP / Load FHP footer buttons (.bar-btn), with the fold
          button beside them. */}
      <div className="tree-toolbar">
        <span
          className="bar-btn"
          role="button"
          tabIndex={0}
          aria-label="Show all categories"
          onClick={() => onToggleAll(true)}
        >
          Show all
        </span>
        <span
          className="bar-btn"
          role="button"
          tabIndex={0}
          aria-label="Hide all categories"
          onClick={() => onToggleAll(false)}
        >
          Hide all
        </span>
        <span
          className="fold"
          role="button"
          tabIndex={0}
          aria-label={everythingExpanded ? "Collapse all" : "Expand all"}
          onClick={() => onExpandAll(!everythingExpanded)}
        >
          {/* native chevron glyph (2026-11-25 mock decision), not a text
              triangle: the mono "▾" read as a cramped box inside the 24px
              chrome button. Disclosure convention (owner, 2026-12-03
              "наоборот"): collapsed tree points down (the click will
              expand), everything expanded flips the chevron up. */}
          <svg
            width={13}
            height={8}
            viewBox="0 0 9 6"
            aria-hidden="true"
            style={{ transform: everythingExpanded ? "rotate(180deg)" : undefined }}
          >
            <path
              d="M1 1l3.5 3.5L8 1"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </div>
      <div className="tree" role="tree" aria-label="Categories">
        {allOpen || search !== "" ? renderNodes(tree.children, 0) : null}
      </div>
    </>
  );
}
