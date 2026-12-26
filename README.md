# Drag to Reorder for Bases

An Obsidian community plugin that lets you reorder notes in [Bases](https://obsidian.md/bases) by dragging — like the "Move" column in the promo screenshot — in two ways:

1. **Built-in Table view (primary)** — every row of the core Bases table gets Move controls (drag grip + ↑ / ↓ buttons). Choose the style in settings: a **hover pill** at the row's right edge, an **always-visible pill**, or a **dedicated first “Move” column** (recommended on touch devices, where hover doesn't exist). The Move column stays **frozen** while scrolling horizontally, and on touch/narrow layouts it shrinks to grip-only (arrows hidden). Drag the grip onto another row, or use ↑ / ↓. You keep everything the native table does: editing cells, summaries, column resizing, sorting menus.
2. **Dedicated view** — a real custom Bases view named **"Drag reorder table"** with a persistent **Move** first column (grip + ↑ / ↓), then your chosen properties, grouped exactly like the native table. Add it from the view selector (`+` → Drag reorder table) in any base.

## Grouping

Both surfaces respect Bases grouping and reorder **within a group**:

- Dragging in the Draft group never disturbs Review rows, and vice versa. Ranks restart per group (10, 20, 30…).
- ↑ is disabled on a group's first row, ↓ on its last row.
- Dragging onto a row of another group does nothing. To move a note between groups, change its group-by property in the table (that's what determines the group).
- Right-click a grip/pill → **Reset manual order** for that group, or for the whole view.

## Where the order is stored

Two modes (the dedicated view has its own per-view setting; the built-in table uses the plugin setting):

| Mode | How it works |
| --- | --- |
| **Rank property** (default) | Writes `rank: 10, 20, 30…` into each note's frontmatter in the affected group (only changed values are written). Sorting *any* view by `rank` then shows the same manual order. Property name is configurable (default `rank`). |
| **View only** | Stores the ordered list of note paths inside the `.base` file for that view. No note is modified. Requires opening the `.base` file itself (not an embedded block). |

Notes without a rank yet appear after ranked ones, in the view's configured sort order, until their group is first reordered.

### Manual order and sorting

Manual order works like a real Bases sort, instead of silently replacing the view's sort:

- **Rank property mode** — the first time you reorder a view that already has a sort, the plugin warns you and adds the rank property as the first sort key (ascending). Your existing sort stays after it as a tie-breaker. Remove the rank sort in the view's sort menu to return to normal sorting.
- **View only mode** — the first time you reorder a view that already has a sort, the plugin warns you and removes the view's current sort, because the saved view order is the order. Add any sort again to return to normal sorting.
- A view with a sort that is not the manual order keeps sorting normally; the plugin does not override it.
- **Reset manual order** also removes the rank sort that manual order added.

## Example `.base`

```yaml
views:
  - type: bases-drag-reorder
    name: Writing queue
    groupBy:
      property: status
      direction: ASC
    order:
      - file.name
```

## Install in a vault

```sh
npm install
npm run build
npm run deploy   # VAULT=/path/to/vault npm run deploy
```

Then enable **Drag to Reorder for Bases** under Settings → Community plugins.

> **Disable other Bases row-order plugins** (e.g. `bases-table-row-order`) while using this one — two patches on the same table produce duplicate handles and competing orders. This plugin was installed in the author's vault with that plugin disabled.

## Settings

- **Built-in table: order storage** — rank property vs view-only.
- **Rank property** — frontmatter key (default `rank`); the dedicated view can override per view.
- **Move controls in built-in table** — `Hover pill`, `Always-visible pill`, or `Dedicated Move column` (a real first column in the native table; best for touch/mobile).
- **Show up/down buttons** — ↑/↓ next to the grip on every device, or hide them (the Move column then shrinks to grip-only, which saves space on mobile). This is the keyboard/touch-friendly alternative to dragging (also: focus a grip and use `↑` / `↓` keys). The dedicated view has its own per-view version of this toggle.

## Limitations

- The built-in table integration uses undocumented Bases internals (guarded by feature checks). If a future Obsidian update changes them, the pill is disabled for that view with a console warning, and the dedicated view keeps working — rebuilding for the new internals is the fix.
- Rank mode only writes Markdown files; other files in a base are skipped with a notice.
- Reordering is within-group only (see Grouping above).
- Minimum Obsidian version: **1.10.0** (Bases custom views).

## Development

```sh
npm run dev    # esbuild watch
npm run build  # tsc type-check + production bundle to main.js
npm test       # unit tests for the pure ordering logic (src/order.ts)
npm run deploy # copy main.js/manifest.json/styles.css into the vault plugin folder
```

Source layout: `src/main.ts` (plugin, dedicated view, table patch), `src/order.ts` (pure, tested ordering helpers), `styles.css`.

## License

MIT.
