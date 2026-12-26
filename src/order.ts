// Pure ordering helpers shared by the built-in table patch and the dedicated
// drag-reorder view. No Obsidian imports here so the logic can be unit tested
// with plain Node.

export type OrderMode = "rank" | "view";

export interface ViewSort {
	property: string;
	direction?: string;
}

export type SortReconcileAction = "none" | "add-rank-sort" | "clear-sort";

/** Compare property ids while ignoring the optional `note.` prefix. */
function isRankProperty(property: string, rankId: string): boolean {
	const normalize = (value: string) => value.trim().replace(/^note\./, "");
	return normalize(property) === normalize(rankId);
}

/**
 * A manual reorder is applied like a real Bases sort:
 * - rank mode: the rank property leads the view's sort (ascending), and any
 *   existing sorts stay as tie-breakers after it.
 * - view mode: the saved view order replaces a configured sort, so that sort
 *   is cleared.
 * Returns "none" when the view sort already matches manual order.
 */
export function planSortForManualOrder(
	mode: OrderMode,
	sorts: ViewSort[],
	rankId: string
): { action: SortReconcileAction; nextSort: ViewSort[] | null } {
	if (mode === "rank") {
		const first = sorts[0];
		if (first && isRankProperty(first.property, rankId) && (first.direction ?? "ASC").toUpperCase() !== "DESC") {
			return { action: "none", nextSort: null };
		}
		return {
			action: "add-rank-sort",
			nextSort: [
				{ property: rankId, direction: "ASC" },
				...sorts.filter((sort) => sort && !isRankProperty(sort.property, rankId)),
			],
		};
	}
	if (sorts.length === 0) return { action: "none", nextSort: null };
	return { action: "clear-sort", nextSort: null };
}

/**
 * True when the manual order should be shown instead of a native Bases sort.
 * No configured sort means manual order (or the default order when no ranks
 * exist yet). A configured sort wins, so normal sorting always works again.
 */
export function isManualOrderActive(
	mode: OrderMode,
	sorts: ViewSort[],
	rankId: string
): boolean {
	if (mode === "rank") {
		const first = sorts[0];
		if (!first) return true;
		return isRankProperty(first.property, rankId) && (first.direction ?? "ASC").toUpperCase() !== "DESC";
	}
	return sorts.length === 0;
}

/** Remove the rank property from a sort list. Returns null when nothing changes. */
export function removeRankFromSorts(sorts: ViewSort[], rankId: string): ViewSort[] | null {
	if (!sorts.some((sort) => isRankProperty(sort.property, rankId))) return null;
	return sorts.filter((sort) => !isRankProperty(sort.property, rankId));
}

export const RANK_STEP = 10;
export const DEFAULT_RANK_PROPERTY = "rank";
export const VIEW_ORDER_KEY = "basesDragReorderOrder";

export function rankForIndex(index: number): number {
	return (index + 1) * RANK_STEP;
}

/** Strip a leading `note.` prefix and reject names that cannot be a frontmatter key. */
export function sanitizeRankProperty(raw: string | null | undefined): string {
	let name = (raw ?? "").trim();
	if (name.startsWith("note.")) name = name.slice("note.".length).trim();
	if (!name || /[\[\]#:\n\r]/.test(name) || name.includes(".")) {
		return DEFAULT_RANK_PROPERTY;
	}
	return name;
}

export function rankPropertyId(raw: string | null | undefined): string {
	return `note.${sanitizeRankProperty(raw)}`;
}

/**
 * Move `source` to just before (or after) `target` in a list of paths.
 * Returns null when nothing would change.
 */
export function movePath(
	paths: string[],
	source: string,
	target: string,
	after: boolean
): string[] | null {
	const from = paths.indexOf(source);
	if (from === -1 || source === target || !paths.includes(target)) return null;
	const next = [...paths];
	next.splice(from, 1);
	next.splice(next.indexOf(target) + (after ? 1 : 0), 0, source);
	if (next.every((path, i) => path === paths[i])) return null;
	return next;
}

/** Stable sort by a numeric rank. Missing ranks (NaN) go last, keeping input order. */
export function sortByRank<T>(items: T[], rankOf: (item: T) => number): T[] {
	return items
		.map((item, index) => ({ item, index, rank: rankOf(item) }))
		.sort((a, b) => {
			const ar = Number.isFinite(a.rank) ? a.rank : Number.POSITIVE_INFINITY;
			const br = Number.isFinite(b.rank) ? b.rank : Number.POSITIVE_INFINITY;
			return ar === br ? a.index - b.index : ar - br;
		})
		.map((entry) => entry.item);
}

/** Stable sort by position in a saved list of paths. Unlisted paths go last, keeping input order. */
export function sortBySavedOrder<T>(
	items: T[],
	pathOf: (item: T) => string,
	saved: string[]
): T[] {
	const rank = new Map(saved.map((path, i) => [path, i]));
	return items
		.map((item, index) => ({ item, index, rank: rank.get(pathOf(item)) ?? Number.POSITIVE_INFINITY }))
		.sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
		.map((entry) => entry.item);
}

/**
 * Splice a reordered group's paths back into the saved view order,
 * keeping every other path (other groups / filtered-out rows) in its slot.
 */
export function mergeGroupIntoSavedOrder(
	saved: string[],
	allPaths: string[],
	groupNewOrder: string[]
): string[] {
	const visible = new Set(groupNewOrder);
	const all = [...new Set([...saved.filter((p) => allPaths.includes(p)), ...allPaths])];
	let index = 0;
	return all.map((path) => (visible.has(path) ? groupNewOrder[index++] : path));
}

export function signatureOf(paths: string[]): string {
	return [...paths].sort().join("\u0001");
}

export function samePathSet(a: string[], b: string[]): boolean {
	if (a.length !== b.length) return false;
	const set = new Set(a);
	return b.every((path) => set.has(path));
}

export function pathsEqual(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((path, i) => path === b[i]);
}
