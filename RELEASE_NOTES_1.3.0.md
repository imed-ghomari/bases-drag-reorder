# Drag to Reorder for Bases 1.3.0

Manual order now works together with Bases sorting, and it is always clear what the plugin changed.

## Manual order is a real sort

When a view already has a sort and you drag a row (or use the ↑/↓ buttons), Drag to Reorder no longer silently overrides that sort.

- **Rank property mode**: you get a warning, then the rank property is added as the first sort key of the view. Your existing sort stays after it as a tie-breaker. All rows get rank values, so the dragged order is shown.
- **View only mode**: you get a warning that the view's current sort will be removed, because the order saved in the `.base` file is the order. After that the manual order is shown.
- If the view already has the rank sort first, nothing changes and no warning appears.

## Normal sorting works again

- When a view has a sort that is not the manual order (for example sorted by name or date), that sort now wins. The plugin no longer replaces it with manual order.
- To go back to normal sorting after using manual order, change the view's sort in the sort menu as usual: pick another property, or remove the rank sort. Sorting works immediately.
- **Reset manual order** now also removes the rank sort the plugin added, so the view returns to its previous sorting setup (rank mode).

## Good to know

- Existing bases with no sort keep showing their manual order, so nothing is lost after the update.
- The dedicated "Drag reorder table" view follows the same rules.
