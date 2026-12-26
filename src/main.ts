import {
	App,
	BasesEntry,
	BasesPropertyId,
	BasesView,
	Component,
	Menu,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	setIcon,
	type BasesAllOptions,
	type QueryController,
} from "obsidian";
import {
	DEFAULT_RANK_PROPERTY,
	OrderMode,
	VIEW_ORDER_KEY,
	ViewSort,
	isManualOrderActive,
	movePath,
	pathsEqual,
	planSortForManualOrder,
	rankForIndex,
	rankPropertyId,
	removeRankFromSorts,
	samePathSet,
	sanitizeRankProperty,
	signatureOf,
	sortByRank,
	sortBySavedOrder,
	mergeGroupIntoSavedOrder,
} from "./order";

const VIEW_TYPE_ID = "bases-drag-reorder";

/** How the Move controls appear in the built-in Bases table. */
type TableMoveStyle = "pill-hover" | "pill-always" | "column";

interface BasesDragReorderSettings {
	/** Default frontmatter property used to store manual order. */
	rankProperty: string;
	/** How the built-in table patch stores order. */
	tableStorage: OrderMode;
	/** Built-in table Move controls: floating pill on hover/always, or a real first column. */
	tableMoveStyle: TableMoveStyle;
	/** @deprecated migrated into tableMoveStyle on load; kept in sync. */
	pillVisibility: "hover" | "always";
	/** Show the up/down buttons next to the grip. */
	showArrows: boolean;
}

const DEFAULT_SETTINGS: BasesDragReorderSettings = {
	rankProperty: DEFAULT_RANK_PROPERTY,
	tableStorage: "rank",
	tableMoveStyle: "pill-hover",
	pillVisibility: "hover",
	showArrows: true,
};

/** Width reserved for the injected Move column in the built-in table. */
const MOVE_COL_WIDTH = 116;
/** Compact width on touch/narrow layouts: grip only, arrows hidden via CSS. */
const MOVE_COL_WIDTH_COMPACT = 44;

/**
 * Current Move column width. Arrows visibility is a user setting (not
 * form-factor driven): with arrows it fits grip + ↑ + ↓, without them
 * it shrinks to grip-only.
 */
function moveColWidth(showArrows: boolean): number {
	return showArrows ? MOVE_COL_WIDTH : MOVE_COL_WIDTH_COMPACT;
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function entryPath(entry: BasesEntry): string {
	return entry.file.path;
}

function numericValue(value: unknown): number {
	if (!value) return Number.NaN;
	const maybeData = (value as { data?: unknown }).data;
	if (typeof maybeData === "number") return maybeData;
	if (typeof maybeData === "string" && maybeData.trim() !== "") {
		const parsed = Number(maybeData);
		if (Number.isFinite(parsed)) return parsed;
	}
	const text = String(value).trim();
	if (!text) return Number.NaN;
	const parsed = Number(text);
	return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function entryRank(entry: BasesEntry, rankProp: string): number {
	try {
		return numericValue(entry.getValue(rankPropertyId(rankProp) as BasesPropertyId));
	} catch {
		return Number.NaN;
	}
}

function savedViewOrder(config: { get: (key: string) => unknown }): string[] {
	const value = config.get(VIEW_ORDER_KEY);
	return Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : [];
}

type SortAwareConfig = {
	get?: (key: string) => unknown;
	getSort?: () => unknown;
	set: (key: string, value: unknown) => void;
};

/** Read the view's Bases sort list from the public API, with a config fallback. */
function viewSortsOf(config: SortAwareConfig): ViewSort[] {
	let raw: unknown;
	try {
		if (typeof config.getSort === "function") raw = config.getSort();
	} catch {
		raw = undefined;
	}
	if (!Array.isArray(raw) && typeof config.get === "function") {
		try {
			raw = config.get("sort");
		} catch {
			raw = undefined;
		}
	}
	if (!Array.isArray(raw)) return [];
	const sorts: ViewSort[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const record = item as { property?: unknown; direction?: unknown };
		if (typeof record.property !== "string" || !record.property) continue;
		sorts.push({
			property: record.property,
			direction: typeof record.direction === "string" ? record.direction : "ASC",
		});
	}
	return sorts;
}

/**
 * Make manual order work like a real Bases sort before the first reorder.
 * Rank mode puts the rank property first and keeps existing sorts as
 * tie-breakers. View mode removes the existing sort because the saved view
 * order is the order. The user is warned whenever an existing sort changes.
 */
function applyManualSortToView(config: SortAwareConfig, mode: OrderMode, rankProp: string): void {
	const sorts = viewSortsOf(config);
	const plan = planSortForManualOrder(mode, sorts, rankPropertyId(rankProp));
	if (plan.action === "none") return;

	try {
		config.set("sort", plan.nextSort);
	} catch (error) {
		console.warn("[bases-drag-reorder] could not update the view sort", error);
		return;
	}

	if (plan.action === "add-rank-sort" && sorts.length > 0) {
		new Notice(
			`Manual order uses the “${rankProp}” property. Sorting this view now puts ${rankProp} first, so manual order works together with sorting. Your existing sort stays as a tie-breaker. Remove the ${rankProp} sort in the view's sort menu to return to normal sorting.`,
			12000
		);
	} else if (plan.action === "clear-sort") {
		new Notice(
			"Manual order is stored in this view only. The view's current sort was removed so the manual order can show. Add a sort again from the view's sort menu to return to normal sorting.",
			12000
		);
	}
}

/** Reset manual order: remove the rank sort that manual order added, if any. */
function removeManualRankSort(config: SortAwareConfig, rankProp: string): void {
	const next = removeRankFromSorts(viewSortsOf(config), rankPropertyId(rankProp));
	if (!next) return;
	try {
		config.set("sort", next.length > 0 ? next : null);
	} catch (error) {
		console.warn("[bases-drag-reorder] could not reset the view sort", error);
	}
}

function planGroupMove(
	entries: BasesEntry[],
	source: string,
	target: string,
	after: boolean
): { newPaths: string[]; orderedEntries: BasesEntry[] } | null {
	const paths = entries.map(entryPath);
	const newPaths = movePath(paths, source, target, after);
	if (!newPaths) return null;
	const byPath = new Map(entries.map((e) => [e.file.path, e]));
	const orderedEntries = newPaths
		.map((p) => byPath.get(p))
		.filter((e): e is BasesEntry => !!e);
	return { newPaths, orderedEntries };
}

function sortGroupEntries(
	entries: BasesEntry[],
	mode: OrderMode,
	rankProp: string,
	config: { get: (key: string) => unknown },
	optimisticPaths?: string[]
): BasesEntry[] {
	if (optimisticPaths && samePathSet(optimisticPaths, entries.map(entryPath))) {
		const byPath = new Map(entries.map((e) => [e.file.path, e]));
		return optimisticPaths
			.map((p) => byPath.get(p))
			.filter((e): e is BasesEntry => !!e);
	}
	if (mode === "view") {
		return sortBySavedOrder(entries, entryPath, savedViewOrder(config));
	}
	return sortByRank(entries, (e) => entryRank(e, rankProp));
}

async function writeRanks(
	app: App,
	entriesInOrder: BasesEntry[],
	rankProp: string
): Promise<{ written: number; skipped: number }> {
	let written = 0;
	let skipped = 0;
	for (let i = 0; i < entriesInOrder.length; i++) {
		const file = entriesInOrder[i].file;
		if (file.extension !== "md") {
			skipped++;
			continue;
		}
		const desired = rankForIndex(i);
		if (entryRank(entriesInOrder[i], rankProp) === desired) continue;
		try {
			await app.fileManager.processFrontMatter(file, (frontmatter) => {
				frontmatter[rankProp] = desired;
			});
			written++;
		} catch (error) {
			console.error(`[bases-drag-reorder] could not write rank to ${file.path}`, error);
			skipped++;
		}
	}
	return { written, skipped };
}

async function clearRanks(
	app: App,
	entries: BasesEntry[],
	rankProp: string
): Promise<{ cleared: number; skipped: number }> {
	let cleared = 0;
	let skipped = 0;
	for (const entry of entries) {
		const file = entry.file;
		if (file.extension !== "md") {
			skipped++;
			continue;
		}
		const existing = app.metadataCache.getFileCache(file)?.frontmatter?.[rankProp];
		if (existing === undefined) continue;
		try {
			await app.fileManager.processFrontMatter(file, (frontmatter) => {
				delete frontmatter[rankProp];
			});
			cleared++;
		} catch (error) {
			console.error(`[bases-drag-reorder] could not clear rank on ${file.path}`, error);
			skipped++;
		}
	}
	return { cleared, skipped };
}

async function persistGroupOrder(options: {
	app: App;
	mode: OrderMode;
	rankProp: string;
	config: { get: (key: string) => unknown; set: (key: string, value: unknown) => void };
	allPaths: string[];
	orderedEntries: BasesEntry[];
	newPaths: string[];
}): Promise<void> {
	const { app, mode, rankProp, config, allPaths, orderedEntries, newPaths } = options;
	if (mode === "rank") {
		const result = await writeRanks(app, orderedEntries, rankProp);
		if (result.skipped > 0) {
			new Notice(
				`Drag to Reorder: ${result.skipped} file(s) could not store a rank (rank order only works for Markdown files).`,
				6000
			);
		}
		return;
	}
	const merged = mergeGroupIntoSavedOrder(savedViewOrder(config), allPaths, newPaths);
	config.set(VIEW_ORDER_KEY, merged);
}

function makeIconButton(
	doc: Document,
	cls: string,
	icon: string,
	label: string
): HTMLButtonElement {
	const button = doc.createElement("button");
	button.type = "button";
	button.className = cls;
	button.title = label;
	button.setAttribute("aria-label", label);
	setIcon(button, icon);
	return button;
}

function findScroller(start: HTMLElement): HTMLElement | null {
	let el: HTMLElement | null = start;
	const view = start.ownerDocument.defaultView;
	while (el && el !== start.ownerDocument.body) {
		if (view && el.scrollHeight > el.clientHeight + 4) {
			const style = view.getComputedStyle(el);
			if (style.overflowY === "auto" || style.overflowY === "scroll") return el;
		}
		el = el.parentElement;
	}
	return null;
}

function scrollNearEdge(scroller: HTMLElement | null, x: number, y: number): void {
	if (!scroller) return;
	const rect = scroller.getBoundingClientRect();
	if (x < rect.left || x > rect.right) return;
	if (y >= rect.top && y < rect.top + 30) scroller.scrollTop -= 14;
	else if (y <= rect.bottom && y > rect.bottom - 30) scroller.scrollTop += 14;
}

// ---------------------------------------------------------------------------
// Dedicated drag-reorder view (real Move column, like the promo screenshot)
// ---------------------------------------------------------------------------

interface DragState {
	sourcePath: string;
	groupIndex: number;
	pointerId: number;
	startX: number;
	startY: number;
	lastX: number;
	lastY: number;
	gripEl: HTMLElement;
	scroller: HTMLElement | null;
	targetPath: string | null;
	targetRow: HTMLElement | null;
	after: boolean;
	raf: number;
	win: Window;
}

class DragReorderView extends BasesView {
	type: string = VIEW_TYPE_ID;

	private rootEl: HTMLElement;
	private scrollerEl: HTMLElement;
	private plugin: BasesDragReorderPlugin;
	private drag: DragState | null = null;
	private optimistic = new Map<string, string[]>();
	private focusAfterRender: string | null = null;

	constructor(controller: QueryController, containerEl: HTMLElement, plugin: BasesDragReorderPlugin) {
		super(controller);
		this.plugin = plugin;
		this.scrollerEl = containerEl;
		this.rootEl = containerEl.createDiv({ cls: "bdr-root" });
		this.registerRootEvents();
	}

	private get mode(): OrderMode {
		return this.config.get("mode") === "view" ? "view" : "rank";
	}

	private get rankProp(): string {
		const value = this.config.get("rankProperty");
		const raw = typeof value === "string" && value.trim() ? value : this.plugin.settings.rankProperty;
		return sanitizeRankProperty(raw);
	}

	private get manualOrderActive(): boolean {
		return isManualOrderActive(
			this.mode,
			viewSortsOf(this.config as SortAwareConfig),
			rankPropertyId(this.rankProp)
		);
	}

	private get showArrows(): boolean {
		const value = this.config.get("showArrows");
		return typeof value === "boolean" ? value : this.plugin.settings.showArrows;
	}

	private get showHint(): boolean {
		const value = this.config.get("showHint");
		return typeof value === "boolean" ? value : true;
	}

	private registerRootEvents(): void {
		const root = this.rootEl;
		const win = (root.ownerDocument.defaultView ?? window) as Window;

		this.registerDomEvent(root, "pointerdown", (ev: PointerEvent) => {
			const grip = (ev.target as HTMLElement | null)?.closest?.(".bdr-grip") as HTMLElement | null;
			if (!grip || !root.contains(grip) || ev.button !== 0) return;
			const row = grip.closest("tr.bdr-row") as HTMLElement | null;
			if (!row?.dataset.path) return;
			ev.preventDefault();
			this.drag = {
				sourcePath: row.dataset.path,
				groupIndex: Number(row.dataset.group ?? 0),
				pointerId: ev.pointerId,
				startX: ev.clientX,
				startY: ev.clientY,
				lastX: ev.clientX,
				lastY: ev.clientY,
				gripEl: grip,
				scroller: findScroller(root) ?? this.scrollerEl,
				targetPath: null,
				targetRow: null,
				after: false,
				raf: 0,
				win,
			};
			try {
				grip.setPointerCapture(ev.pointerId);
			} catch {
				/* pointer capture is best-effort */
			}
			row.classList.add("bdr-dragging");
			grip.classList.add("is-dragging");
			this.drag.raf = win.requestAnimationFrame(() => this.trackDrag());
		});

		this.registerDomEvent(win, "pointermove", (ev: PointerEvent) => {
			if (!this.drag || ev.pointerId !== this.drag.pointerId) return;
			this.drag.lastX = ev.clientX;
			this.drag.lastY = ev.clientY;
			this.updateDropTarget(ev.clientX, ev.clientY);
		});
		this.registerDomEvent(win, "pointerup", (ev: PointerEvent) => {
			if (!this.drag || ev.pointerId !== this.drag.pointerId) return;
			const { sourcePath, groupIndex, targetPath, after } = this.drag;
			this.updateDropTarget(ev.clientX, ev.clientY);
			const finalTarget = this.drag?.targetPath ?? targetPath;
			const finalAfter = this.drag?.after ?? after;
			this.endDrag();
			if (finalTarget) void this.commitMove(groupIndex, sourcePath, finalTarget, finalAfter, null);
		});
		this.registerDomEvent(win, "pointercancel", () => this.endDrag());
		this.registerDomEvent(win, "blur", () => this.endDrag());
		this.registerDomEvent(win, "keydown", (ev: KeyboardEvent) => {
			if (this.drag && ev.key === "Escape") {
				ev.preventDefault();
				this.endDrag();
			}
		});

		this.registerDomEvent(root, "click", (ev: MouseEvent) => {
			const target = ev.target as HTMLElement | null;
			if (!target) return;
			const up = target.closest(".bdr-move-up") as HTMLElement | null;
			const down = target.closest(".bdr-move-down") as HTMLElement | null;
			if (up || down) {
				const row = (up ?? down)?.closest("tr.bdr-row") as HTMLElement | null;
				if (!row?.dataset.path) return;
				ev.preventDefault();
				const dir = up ? -1 : 1;
				this.moveByOne(Number(row.dataset.group ?? 0), row.dataset.path, dir, up ? "up" : "down");
				return;
			}
			const link = target.closest("a.bdr-file-link") as HTMLElement | null;
			if (link) {
				const row = link.closest("tr.bdr-row") as HTMLElement | null;
				const path = row?.dataset.path;
				if (!path) return;
				ev.preventDefault();
				const newLeaf = ev.shiftKey ? "split" : ev.metaKey || ev.ctrlKey ? "tab" : false;
				void this.app.workspace.openLinkText(path, "", newLeaf);
			}
		});

		this.registerDomEvent(root, "keydown", (ev: KeyboardEvent) => {
			const grip = (ev.target as HTMLElement | null)?.closest?.(".bdr-grip") as HTMLElement | null;
			if (!grip || !["ArrowUp", "ArrowDown"].includes(ev.key)) return;
			const row = grip.closest("tr.bdr-row") as HTMLElement | null;
			if (!row?.dataset.path) return;
			ev.preventDefault();
			const upKey = ev.key === "ArrowUp";
			this.moveByOne(
				Number(row.dataset.group ?? 0),
				row.dataset.path,
				upKey ? -1 : 1,
				this.showArrows ? (upKey ? "up" : "down") : "grip"
			);
		});

		this.registerDomEvent(root, "contextmenu", (ev: MouseEvent) => {
			const cell = (ev.target as HTMLElement | null)?.closest?.(".bdr-move-cell");
			if (!cell || !root.contains(cell)) return;
			const row = cell.closest("tr.bdr-row") as HTMLElement | null;
			if (!row?.dataset.path) return;
			ev.preventDefault();
			const groupIndex = Number(row.dataset.group ?? 0);
			new Menu()
				.addItem((item) =>
					item
						.setTitle("Reset manual order for this group")
						.setIcon("rotate-ccw")
						.onClick(() => void this.resetGroup(groupIndex))
				)
				.addItem((item) =>
					item
						.setTitle("Reset manual order for the whole view")
						.setIcon("rotate-ccw")
						.onClick(() => void this.resetAll())
				)
				.showAtMouseEvent(ev);
		});
	}

	private dataVersion = 0;

	onDataUpdated(): void {
		this.dataVersion++;
		try {
			this.render();
		} catch (error) {
			console.error("[bases-drag-reorder] dedicated view render failed", error);
			try {
				this.rootEl.empty();
				this.rootEl.createDiv({
					cls: "bdr-empty",
					text: "Drag to reorder view failed to render. See the developer console for details.",
				});
			} catch {
				/* nothing more we can do */
			}
		}
	}

	/**
	 * After persisting a reorder, prefer the fresh render Bases sends us once
	 * the writes land. Rendering immediately would paint stale entry
	 * snapshots (e.g. a just-toggled checkbox) over current values.
	 */
	private scheduleRenderAfterCommit(): void {
		const version = this.dataVersion;
		const win = this.rootEl.ownerDocument.defaultView ?? window;
		win.setTimeout(() => {
			if (this.dataVersion === version) this.render();
		}, 1500);
	}

	private columns(): BasesPropertyId[] {
		let order = this.config.getOrder();
		if (!order || order.length === 0) order = (this.data?.properties ?? []) as BasesPropertyId[];
		if (!order || order.length === 0) order = ["file.name"] as BasesPropertyId[];
		const rankId = rankPropertyId(this.rankProp);
		return order.filter((p) => !(this.mode === "rank" && p === rankId));
	}

	private displayedEntries(groupIndex: number): BasesEntry[] {
		const group = this.data?.groupedData?.[groupIndex];
		if (!group) return [];
		if (!this.manualOrderActive) return group.entries;
		const sig = signatureOf(group.entries.map(entryPath));
		return sortGroupEntries(group.entries, this.mode, this.rankProp, this.config, this.optimistic.get(sig));
	}

	private render(): void {
		if (this.drag) this.endDrag();
		const root = this.rootEl;
		root.empty();
		if (!this.data) return;

		const mode = this.mode;
		const rankProp = this.rankProp;

		if (this.showHint) {
			const hint = root.createDiv({ cls: "bdr-hint" });
			hint.textContent =
				mode === "rank"
					? `Drag a handle onto a row to place it before that row. Ranks are stored in the “${rankProp}” property (10, 20, 30…); sorting another view by ${rankProp} shows the same order. Right-click a handle to reset.`
					: "Drag a handle onto a row to place it before that row. Order is stored in this view only (in the .base file). Right-click a handle to reset.";
		}

		const groups = this.data.groupedData ?? [];
		const total = groups.reduce((sum, g) => sum + g.entries.length, 0);
		if (total === 0) {
			root.createDiv({ cls: "bdr-empty", text: "No notes match this view." });
			return;
		}

		const columns = this.columns();
		const showArrows = this.showArrows;
		const manualActive = this.manualOrderActive;

		groups.forEach((group, groupIndex) => {
			const sig = signatureOf(group.entries.map(entryPath));
			const optimisticPaths = this.optimistic.get(sig);
			if (manualActive && optimisticPaths && mode === "rank") {
				const byRank = sortByRank(group.entries, (e) => entryRank(e, rankProp)).map(entryPath);
				if (pathsEqual(byRank, optimisticPaths)) this.optimistic.delete(sig);
			}
			const entries = manualActive
				? sortGroupEntries(
					group.entries,
					mode,
					rankProp,
					this.config,
					this.optimistic.get(sig)
				)
				: group.entries;
			if (entries.length === 0) return;

			const section = root.createDiv({ cls: "bdr-group" });
			if (group.hasKey() && group.key) {
				const heading = section.createEl("h3", { cls: "bdr-group-title" });
				try {
					group.key.renderTo(heading, this.app.renderContext);
					if (!heading.textContent?.trim()) heading.textContent = group.key.toString();
				} catch {
					heading.textContent = group.key.toString();
				}
			}

			const table = section.createEl("table", { cls: "bdr-table" });
			const thead = table.createEl("thead");
			const headRow = thead.createEl("tr");
			const moveTh = headRow.createEl("th", { cls: "bdr-move-col", text: "Move" });
			if (!showArrows) {
				moveTh.style.width = "48px";
				moveTh.style.minWidth = "48px";
			}
			for (const prop of columns) {
				headRow.createEl("th", { text: this.config.getDisplayName(prop) });
			}

			const tbody = table.createEl("tbody");
			entries.forEach((entry, index) => {
				const row = tbody.createEl("tr", {
					cls: "bdr-row",
					attr: { "data-path": entry.file.path, "data-group": String(groupIndex) },
				});
				const moveCell = row.createEl("td", { cls: "bdr-move-cell" });
				if (!showArrows) {
					moveCell.style.width = "48px";
					moveCell.style.minWidth = "48px";
				}
				const controls = moveCell.createDiv({ cls: "bdr-move-controls" });
				const doc = controls.ownerDocument;
				const grip = makeIconButton(doc, "bdr-btn bdr-grip", "grip-vertical", "Drag to reorder");
				controls.appendChild(grip);
				if (showArrows) {
					const up = makeIconButton(doc, "bdr-btn bdr-move-up", "arrow-up", "Move up");
					up.disabled = index === 0;
					controls.appendChild(up);
					const down = makeIconButton(doc, "bdr-btn bdr-move-down", "arrow-down", "Move down");
					down.disabled = index === entries.length - 1;
					controls.appendChild(down);
				}
				for (const prop of columns) {
					const cell = row.createEl("td", {
						cls: "bdr-cell",
						attr: { "data-property": prop },
					});
					this.renderCell(entry, prop, cell);
				}
			});
		});

		this.restoreFocus();
	}

	private renderCell(entry: BasesEntry, propId: BasesPropertyId, cell: HTMLElement): void {
		let value = null;
		try {
			value = entry.getValue(propId);
		} catch {
			value = null;
		}
		if (propId === "file.name") {
			if (value) {
				try {
					value.renderTo(cell, this.app.renderContext);
				} catch {
					/* fall through to the manual link below */
				}
				if (cell.querySelector("a")) return;
				cell.empty();
			}
			cell.createEl("a", {
				cls: "internal-link bdr-file-link",
				text: entry.file.basename,
				attr: { href: entry.file.path, "data-href": entry.file.path },
			});
			return;
		}
		if (!value) return;
		try {
			value.renderTo(cell, this.app.renderContext);
		} catch {
			cell.setText(value.toString());
		}
	}

	private restoreFocus(): void {
		if (!this.focusAfterRender) return;
		const separator = this.focusAfterRender.lastIndexOf("|");
		const path = this.focusAfterRender.slice(0, separator);
		const action = this.focusAfterRender.slice(separator + 1);
		this.focusAfterRender = null;
		const rows = this.rootEl.querySelectorAll("tr.bdr-row");
		for (const row of Array.from(rows)) {
			if ((row as HTMLElement).dataset.path !== path) continue;
			const selector =
				action === "up" ? ".bdr-move-up" : action === "down" ? ".bdr-move-down" : ".bdr-grip";
			const button = row.querySelector(selector) as HTMLElement | null;
			button?.focus({ preventScroll: true });
			return;
		}
	}

	private trackDrag(): void {
		const drag = this.drag;
		if (!drag) return;
		scrollNearEdge(drag.scroller, drag.lastX, drag.lastY);
		this.updateDropTarget(drag.lastX, drag.lastY);
		drag.raf = drag.win.requestAnimationFrame(() => this.trackDrag());
	}

	private updateDropTarget(x: number, y: number): void {
		const drag = this.drag;
		if (!drag) return;
		if (Math.max(Math.abs(x - drag.startX), Math.abs(y - drag.startY)) < 4) {
			this.clearDropTarget();
			return;
		}
		const doc = this.rootEl.ownerDocument;
		let rowEl: HTMLElement | null = null;
		for (const el of doc.elementsFromPoint(x, y)) {
			const candidate = (el as HTMLElement).closest?.("tr.bdr-row") as HTMLElement | null;
			if (candidate && this.rootEl.contains(candidate)) {
				rowEl = candidate;
				break;
			}
		}
		this.clearDropTarget();
		if (!rowEl?.dataset.path) return;
		if (rowEl.dataset.path === drag.sourcePath) return;
		if (Number(rowEl.dataset.group ?? -1) !== drag.groupIndex) return;
		const rect = rowEl.getBoundingClientRect();
		drag.after = y >= rect.top + rect.height / 2;
		drag.targetPath = rowEl.dataset.path;
		drag.targetRow = rowEl;
		rowEl.classList.add(drag.after ? "bdr-drop-after" : "bdr-drop-before");
	}

	private clearDropTarget(): void {
		const drag = this.drag;
		if (drag?.targetRow) {
			drag.targetRow.classList.remove("bdr-drop-before", "bdr-drop-after");
			drag.targetRow = null;
			drag.targetPath = null;
		}
	}

	private endDrag(): void {
		const drag = this.drag;
		if (!drag) return;
		this.drag = null;
		drag.win.cancelAnimationFrame(drag.raf);
		this.rootEl
			.querySelectorAll(".bdr-drop-before, .bdr-drop-after, .bdr-dragging")
			.forEach((el) => el.classList.remove("bdr-drop-before", "bdr-drop-after", "bdr-dragging"));
		drag.gripEl.classList.remove("is-dragging");
		try {
			if (drag.gripEl.hasPointerCapture(drag.pointerId)) {
				drag.gripEl.releasePointerCapture(drag.pointerId);
			}
		} catch {
			/* ignore */
		}
	}

	private moveByOne(groupIndex: number, path: string, dir: number, focusAction: string): void {
		const entries = this.displayedEntries(groupIndex);
		const index = entries.findIndex((e) => e.file.path === path);
		const target = entries[index + dir];
		if (!target) return;
		void this.commitMove(groupIndex, path, target.file.path, dir > 0, `${path}|${focusAction}`);
	}

	private async commitMove(
		groupIndex: number,
		source: string,
		target: string,
		after: boolean,
		focusKey: string | null
	): Promise<void> {
		const displayed = this.displayedEntries(groupIndex);
		const plan = planGroupMove(displayed, source, target, after);
		if (!plan) return;
		this.focusAfterRender = focusKey ?? `${source}|grip`;
		try {
			if (this.mode === "rank") {
				this.optimistic.set(signatureOf(displayed.map(entryPath)), plan.newPaths);
			}
			applyManualSortToView(this.config as SortAwareConfig, this.mode, this.rankProp);
			await persistGroupOrder({
				app: this.app,
				mode: this.mode,
				rankProp: this.rankProp,
				config: this.config,
				allPaths: (this.data?.data ?? []).map(entryPath),
				orderedEntries: plan.orderedEntries,
				newPaths: plan.newPaths,
			});
		} catch (error) {
			console.error("[bases-drag-reorder] reorder failed", error);
			new Notice("Drag to Reorder: could not save the new order.", 5000);
		}
		this.scheduleRenderAfterCommit();
	}

	private async resetGroup(groupIndex: number): Promise<void> {
		try {
			if (this.mode === "rank") {
				const entries = this.displayedEntries(groupIndex);
				this.optimistic.delete(signatureOf(entries.map(entryPath)));
				await clearRanks(this.app, entries, this.rankProp);
				removeManualRankSort(this.config as SortAwareConfig, this.rankProp);
			} else {
				this.config.set(VIEW_ORDER_KEY, null);
			}
		} catch (error) {
			console.error("[bases-drag-reorder] reset failed", error);
			new Notice("Drag to Reorder: could not reset the order.", 5000);
		}
		this.scheduleRenderAfterCommit();
	}

	private async resetAll(): Promise<void> {
		try {
			if (this.mode === "rank") {
				this.optimistic.clear();
				await clearRanks(this.app, this.data?.data ?? [], this.rankProp);
				removeManualRankSort(this.config as SortAwareConfig, this.rankProp);
			} else {
				this.config.set(VIEW_ORDER_KEY, null);
			}
		} catch (error) {
			console.error("[bases-drag-reorder] reset failed", error);
			new Notice("Drag to Reorder: could not reset the order.", 5000);
		}
		this.scheduleRenderAfterCommit();
	}
}

// ---------------------------------------------------------------------------
// Built-in Table view patch: injects a Move pill (grip + up/down) into rows
// ---------------------------------------------------------------------------

interface InternalTableView {
	type: string;
	containerEl: HTMLElement;
	scrollEl?: HTMLElement;
	config: {
		type?: string;
		get: (key: string) => unknown;
		getSort?: () => unknown;
		set: (key: string, value: unknown) => void;
		query?: { file?: { extension?: string }; saveFn?: unknown };
	};
	data?: { groupedData?: Array<{ entries: BasesEntry[] }>; data?: BasesEntry[] };
	rows?: Array<{ el: HTMLElement; entry: BasesEntry }>;
	groups?: Array<{ tbodyEl: HTMLElement }>;
	onDataUpdated: () => void;
	onunload: () => void;
	// NOTE: never call the view's clearSelectedCells() here. Despite the
	// name, it is the native "Clear selected cells" action: it writes null
	// into every property in the selected cell range (e.g. erasing a
	// just-checked `now` checkbox when a reorder commits).
}

interface PatchDragState extends Omit<DragState, "targetRow"> {
	targetRow: HTMLElement | null;
}

class TableReorderPatch extends Component {
	onStopped: (() => void) | null = null;

	private view: InternalTableView;
	private plugin: BasesDragReorderPlugin;
	private doc: Document;
	private win: Window;
	private originalUpdateFn: () => void;
	private originalUnloadFn: () => void;
	private baselines = new WeakMap<object, BasesEntry[]>();
	private optimistic = new Map<string, string[]>();
	private observer: MutationObserver | null = null;
	private overlayObserver: MutationObserver | null = null;
	private injectRaf = 0;
	private injectQueued = false;
	private marker: HTMLElement;
	private drag: PatchDragState | null = null;
	private pendingFocus: string | null = null;
	private stopped = false;
	private warnedUnsupported = false;
	private updateCounter = 0;
	private refreshTimer = 0;

	constructor(view: InternalTableView, plugin: BasesDragReorderPlugin) {
		super();
		this.view = view;
		this.plugin = plugin;
		this.doc = view.containerEl.ownerDocument;
		this.win = this.doc.defaultView ?? window;
		this.originalUpdateFn = view.onDataUpdated;
		this.originalUnloadFn = view.onunload;
		this.marker = this.doc.createElement("div");
		this.marker.className = "bdr-drop-marker";
		this.marker.hidden = true;
		try {
			this.doc.body.appendChild(this.marker);
		} catch {
			/* detached marker is harmless; drop indicator just won't show */
		}
	}

	private wrappedUpdate = (): void => {
		this.updateCounter++;
		if (this.drag && !this.stopped) {
			// Data changed underneath an in-progress drag: cancel it.
			this.endDrag();
		}
		try {
			this.applyOrder();
		} catch (error) {
			console.warn("[bases-drag-reorder] applyOrder failed; rendering with native order.", error);
		}
		// Native render always runs, even if our ordering failed above.
		this.originalUpdateFn.apply(this.view);
		this.injectControls();
	};

	private wrappedUnload = (): void => {
		this.stop(false);
		this.originalUnloadFn.apply(this.view);
	};

	onload(): void {
		const view = this.view as unknown as Record<string, unknown>;
		view.onDataUpdated = this.wrappedUpdate;
		view.onunload = this.wrappedUnload;
		this.registerContainerEvents();
		// Inject synchronously in the observer callback (microtask, before
		// the next paint) so corrections never show an intermediate frame.
		this.observer = new MutationObserver(() => this.injectControls());
		try {
			this.observer.observe(this.view.containerEl, { childList: true, subtree: true });
		} catch {
			this.observer = null;
		}
		// Correct overlay styles in a microtask whenever Bases repositions
		// them (async renders, mouse selection drags) — before the next paint.
		this.overlayObserver = new MutationObserver((records) => {
			for (const record of records) {
				const node = record.target as HTMLElement;
				if (
					node.classList?.contains("bases-table-active-cell") ||
					node.classList?.contains("bases-table-selection")
				) {
					this.adjustOverlay(node);
				}
			}
		});
		try {
			this.overlayObserver.observe(this.scopeEl, {
				attributes: true,
				attributeFilter: ["style"],
				subtree: true,
			});
		} catch {
			this.overlayObserver = null;
		}
		if (this.view.data && this.view.config) {
			try {
				this.wrappedUpdate();
			} catch (error) {
				console.warn("[bases-drag-reorder] initial table render patch failed", error);
			}
		}
		// Lazily created views may not have rendered (or finished layout)
		// when we attach; retry shortly after, and on scroll (virtual
		// tables render rows as they scroll into view).
		this.win.setTimeout(() => this.scheduleInject(), 350);
		this.win.setTimeout(() => this.scheduleInject(), 1200);
	}

	onunload(): void {
		this.stop(false);
	}

	stop(refresh: boolean): void {
		if (this.stopped) return;
		this.stopped = true;
		this.endDrag();
		if (this.observer) {
			this.observer.disconnect();
			this.observer = null;
		}
		if (this.overlayObserver) {
			this.overlayObserver.disconnect();
			this.overlayObserver = null;
		}
		if (this.injectRaf) this.win.clearTimeout(this.injectRaf);
		if (this.refreshTimer) this.win.clearTimeout(this.refreshTimer);
		this.refreshTimer = 0;
		this.injectQueued = false;
		this.marker.remove();
		const view = this.view as unknown as Record<string, unknown>;
		if (view.onDataUpdated === this.wrappedUpdate) view.onDataUpdated = this.originalUpdateFn;
		if (view.onunload === this.wrappedUnload) view.onunload = this.originalUnloadFn;
		try {
			this.restoreColumnWidths();
			for (const el of new Set([this.view.containerEl, this.scopeEl])) {
				el.classList.remove("bdr-pills-always", "bdr-col-mode");
				el.style.removeProperty("--bdr-move-col-width");
			}
			this.scopeEl
				.querySelectorAll(".bdr-pill, .bdr-move-td")
				.forEach((el) => el.remove());
			this.scopeEl
				.querySelectorAll(".bases-table-active-cell, .bases-table-selection")
				.forEach((el) => {
					const node = el as HTMLElement;
					const applied = parseFloat(node.dataset.bdrColOffset ?? "") || 0;
					const current = parseFloat(node.style.insetInlineStart);
					if (applied && Number.isFinite(current)) {
						node.style.insetInlineStart = `${current - applied}px`;
					}
					delete node.dataset.bdrColOffset;
					delete node.dataset.bdrColOffsetValue;
				});
		} catch {
			/* container may already be detached */
		}
		if (refresh && this.view.data?.groupedData) {
			for (const group of this.view.data.groupedData) {
				const baseline = this.baselines.get(group as unknown as object);
				if (baseline) (group as { entries: BasesEntry[] }).entries = baseline;
			}
			try {
				this.originalUpdateFn.apply(this.view);
			} catch {
				/* ignore */
			}
		}
		this.onStopped?.();
		// Unload the component so registerDomEvent listeners are removed.
		// Without this, stopping a patch (e.g. on plugin reload) leaves its
		// pointer handlers attached: orphaned handlers from a previous
		// plugin version keep firing alongside the new ones.
		try {
			this.unload();
		} catch {
			/* already unloaded */
		}
	}

	refresh(): void {
		if (this.stopped) return;
		try {
			this.applyOrder();
			this.originalUpdateFn.apply(this.view);
			this.injectControls();
		} catch (error) {
			console.warn("[bases-drag-reorder] table refresh failed", error);
		}
	}

	/**
	 * After persisting a reorder, let Bases' own data recompute (triggered
	 * by our frontmatter/config writes) drive the next render, so we never
	 * paint stale entry snapshots over just-edited cells. Falls back to a
	 * manual refresh if no update arrives.
	 */
	private scheduleRefreshAfterCommit(): void {
		const counter = this.updateCounter;
		if (this.refreshTimer) this.win.clearTimeout(this.refreshTimer);
		this.refreshTimer = this.win.setTimeout(() => {
			this.refreshTimer = 0;
			if (!this.stopped && this.updateCounter === counter) {
				try {
					this.wrappedUpdate();
				} catch (error) {
					console.warn("[bases-drag-reorder] delayed table refresh failed", error);
				}
			}
		}, 1500);
	}

	private supportsInternals(): boolean {
		const v = this.view as unknown as Record<string, unknown>;
		const config = v.config as Record<string, unknown> | undefined;
		const data = v.data as Record<string, unknown> | undefined;
		return !!(
			v.type === "table" &&
			v.containerEl &&
			config &&
			config.type === "table" &&
			typeof config.get === "function" &&
			typeof config.set === "function" &&
			Array.isArray(data?.groupedData) &&
			Array.isArray(v.rows) &&
			Array.isArray(v.groups)
		);
	}

	private isViewWritable(): boolean {
		const query = this.view.config?.query as
			| { file?: { extension?: string }; saveFn?: unknown }
			| undefined;
		return query?.file?.extension === "base" || typeof query?.saveFn === "function" || !!query?.saveFn;
	}

	private get mode(): OrderMode {
		return this.plugin.settings.tableStorage;
	}

	private get rankProp(): string {
		return sanitizeRankProperty(this.plugin.settings.rankProperty);
	}

	private get manualOrderActive(): boolean {
		return isManualOrderActive(
			this.mode,
			viewSortsOf(this.view.config),
			rankPropertyId(this.rankProp)
		);
	}

	private applyOrder(): void {
		if (!this.supportsInternals()) return;
		if (this.mode === "view" && !this.isViewWritable()) return;
		const groups = this.view.data?.groupedData ?? [];
		if (!this.manualOrderActive) {
			// The view has its own Bases sort that is not the manual order:
			// keep the native sorted order so sorting keeps working.
			for (const group of groups) {
				this.baselines.delete(group as unknown as object);
			}
			return;
		}
		for (const group of groups) {
			const baseline = this.baselines.get(group as unknown as object) ?? group.entries;
			this.baselines.set(group as unknown as object, baseline);
			if (this.mode === "view") {
				group.entries = sortBySavedOrder(baseline, entryPath, savedViewOrder(this.view.config));
				continue;
			}
			const sig = signatureOf(baseline.map(entryPath));
			const optimisticPaths = this.optimistic.get(sig);
			if (optimisticPaths && samePathSet(optimisticPaths, baseline.map(entryPath))) {
				const byRank = sortByRank(baseline, (e) => entryRank(e, this.rankProp));
				if (pathsEqual(byRank.map(entryPath), optimisticPaths)) this.optimistic.delete(sig);
				const byPath = new Map(baseline.map((e) => [e.file.path, e]));
				group.entries = optimisticPaths
					.map((p) => byPath.get(p))
					.filter((e): e is BasesEntry => !!e);
			} else {
				group.entries = sortByRank(baseline, (e) => entryRank(e, this.rankProp));
			}
		}
	}

	private findGroupIndex(rowEl: HTMLElement): number {
		const groups = this.view.groups ?? [];
		return groups.findIndex((g) => g.tbodyEl === rowEl.parentElement);
	}

	private locateRow(el: Element | null): {
		rowEl: HTMLElement;
		entry: BasesEntry;
		groupIndex: number;
	} | null {
		const row = el?.closest?.(".bases-tr") as HTMLElement | null;
		if (!row || !this.view.containerEl.contains(row)) return null;
		const item = (this.view.rows ?? []).find((r) => r.el === row);
		if (!item?.entry?.file?.path) return null;
		const groupIndex = this.findGroupIndex(row);
		if (groupIndex < 0) return null;
		return { rowEl: row, entry: item.entry, groupIndex };
	}

	private ensurePillButtons(pill: HTMLElement): {
		grip: HTMLButtonElement;
		up: HTMLButtonElement | null;
		down: HTMLButtonElement | null;
	} {
		let grip = pill.querySelector(".bdr-grip") as HTMLButtonElement | null;
		if (!grip) {
			grip = makeIconButton(this.doc, "bdr-btn bdr-grip", "grip-vertical", "Drag to reorder");
			pill.insertBefore(grip, pill.firstChild);
		}
		let up = pill.querySelector(".bdr-move-up") as HTMLButtonElement | null;
		let down = pill.querySelector(".bdr-move-down") as HTMLButtonElement | null;
		if (this.plugin.settings.showArrows) {
			if (!up) {
				up = makeIconButton(this.doc, "bdr-btn bdr-move-up", "arrow-up", "Move up");
				pill.appendChild(up);
			}
			if (!down) {
				down = makeIconButton(this.doc, "bdr-btn bdr-move-down", "arrow-down", "Move down");
				pill.appendChild(down);
			}
		} else {
			up?.remove();
			down?.remove();
			up = null;
			down = null;
		}
		return { grip, up, down };
	}

	private get moveStyle(): TableMoveStyle {
		return this.plugin.settings.tableMoveStyle ?? "pill-hover";
	}

	/**
	 * The element that contains both the sticky thead and the table
	 * container. (view.containerEl is only the table container; the thead
	 * is a sibling under view.scrollEl.)
	 */
	private get scopeEl(): HTMLElement {
		const scroll = this.view.scrollEl;
		return scroll && scroll.contains(this.view.containerEl) ? scroll : this.view.containerEl;
	}

	/** Widen thead/container by the Move column width so shifted cells fit. */
	private widenForColumn(): void {
		const scope = this.scopeEl;
		const targets = [
			scope.querySelector(".bases-thead"),
			...Array.from(scope.querySelectorAll(".bases-table-container")),
		].filter((el): el is HTMLElement => !!el);
		const colWidth = moveColWidth(this.plugin.settings.showArrows);
		for (const el of targets) {
			if (!el.classList.contains("bdr-col-widened")) {
				const raw = el.style.width;
				const parsed = parseFloat(raw);
				const base = Number.isFinite(parsed) ? parsed : el.offsetWidth;
				if (!Number.isFinite(base) || base <= 0) continue;
				el.dataset.bdrNativeWidth = raw;
				el.dataset.bdrNativeBase = String(base);
				el.dataset.bdrColWidth = String(colWidth);
				el.style.width = `${base + colWidth}px`;
				el.classList.add("bdr-col-widened");
			} else {
				const base = parseFloat(el.dataset.bdrNativeBase ?? "");
				const prevWidth = parseFloat(el.dataset.bdrColWidth ?? "") || colWidth;
				const current = parseFloat(el.style.width);
				if (!Number.isFinite(base) || !Number.isFinite(current)) continue;
				if (current === base + prevWidth) {
					// Native width unchanged; only the column width may have
					// changed (rotation / resize across the compact breakpoint).
					if (colWidth !== prevWidth) {
						el.dataset.bdrColWidth = String(colWidth);
						el.style.width = `${base + colWidth}px`;
					}
				} else {
					// Native layout changed the width underneath us: re-widen from the new base.
					el.dataset.bdrNativeWidth = el.style.width;
					el.dataset.bdrNativeBase = String(current);
					el.dataset.bdrColWidth = String(colWidth);
					el.style.width = `${current + colWidth}px`;
				}
			}
		}
	}

	private restoreColumnWidths(): void {
		const scope = this.scopeEl;
		scope.querySelectorAll(".bdr-col-widened").forEach((el) => {
			const node = el as HTMLElement;
			node.style.width = node.dataset.bdrNativeWidth ?? "";
			delete node.dataset.bdrNativeWidth;
			delete node.dataset.bdrNativeBase;
			delete node.dataset.bdrColWidth;
			node.classList.remove("bdr-col-widened");
		});
	}

	/**
	 * Bases positions its active-cell/selection overlays from native column
	 * widths only, ignoring our shifted Move column. Offset their
	 * inset-inline-start by the column width (and undo it when leaving
	 * column mode), tracking what we applied so native re-renders that
	 * reset the style are handled correctly.
	 */
	private adjustOverlay(node: HTMLElement): void {
		const target =
			this.moveStyle === "column" ? moveColWidth(this.plugin.settings.showArrows) : 0;
		const current = parseFloat(node.style.insetInlineStart);
		if (!Number.isFinite(current)) return;
		const applied = parseFloat(node.dataset.bdrColOffset ?? "") || 0;
		const lastAdjusted = parseFloat(node.dataset.bdrColOffsetValue ?? "");
		const base = current === lastAdjusted ? current - applied : current;
		const desired = base + target;
		if (desired !== current) node.style.insetInlineStart = `${desired}px`;
		if (target > 0) {
			node.dataset.bdrColOffset = String(target);
			node.dataset.bdrColOffsetValue = String(desired);
		} else {
			delete node.dataset.bdrColOffset;
			delete node.dataset.bdrColOffsetValue;
		}
	}

	private adjustSelectionOverlays(): void {
		this.scopeEl
			.querySelectorAll(".bases-table-active-cell, .bases-table-selection")
			.forEach((el) => this.adjustOverlay(el as HTMLElement));
	}

	/** Keep the Move column frozen at the inline-start edge while the table scrolls horizontally. */
	private updateFrozenColumn(): void {
		if (this.moveStyle !== "column") return;
		const scroller = this.view.scrollEl;
		if (!scroller) return;
		const offset = Math.abs(scroller.scrollLeft);
		this.scopeEl.querySelectorAll(".bdr-move-td").forEach((el) => {
			(el as HTMLElement).style.setProperty("inset-inline-start", `${offset}px`);
		});
	}

	private injectMoveHeader(): void {
		const thead = this.scopeEl.querySelector(".bases-thead");
		if (!thead) return;
		const existing = thead.querySelector(":scope > .bdr-move-td") as HTMLElement | null;
		if (existing) {
			existing.style.width = `${moveColWidth(this.plugin.settings.showArrows)}px`;
			return;
		}
		const th = this.doc.createElement("div");
		th.className = "bases-td bdr-move-td bdr-move-th";
		th.style.setProperty("inset-inline-start", "0px");
		th.style.width = `${moveColWidth(this.plugin.settings.showArrows)}px`;
		const header = this.doc.createElement("div");
		header.className = "bases-table-header";
		const label = this.doc.createElement("div");
		label.className = "bases-table-header-label";
		const name = this.doc.createElement("div");
		name.className = "bases-table-header-name";
		name.textContent = "Move";
		label.appendChild(name);
		header.appendChild(label);
		th.appendChild(header);
		thead.insertBefore(th, thead.firstChild);
	}

	private controlsElFor(el: Element): HTMLElement | null {
		return (el.closest(".bdr-pill") || el.closest(".bdr-move-td")) as HTMLElement | null;
	}

	private injecting = false;

	private warnedInjectError = false;

	private injectControls(): void {
		if (this.injecting) return;
		this.injecting = true;
		try {
			this.injectControlsInner();
		} catch (error) {
			// Never let patch failures break the native table render.
			if (!this.warnedInjectError) {
				this.warnedInjectError = true;
				console.warn(
					"[bases-drag-reorder] table injection failed; handles disabled for this view if it persists.",
					error
				);
			}
		} finally {
			this.injecting = false;
		}
	}

	private injectControlsInner(): void {
		if (this.stopped) return;
		if (!this.supportsInternals()) {
			if (!this.warnedUnsupported) {
				this.warnedUnsupported = true;
				console.warn(
					"[bases-drag-reorder] built-in table internals not recognized; drag handles are disabled for this view."
				);
			}
			return;
		}
		if (this.mode === "view" && !this.isViewWritable()) return;

		const container = this.view.containerEl;
		const scope = this.scopeEl;
		const style = this.moveStyle;
		const columnMode = style === "column";
		for (const el of new Set([container, scope])) {
			el.classList.toggle("bdr-col-mode", columnMode);
			el.classList.toggle("bdr-pills-always", style === "pill-always");
			if (columnMode) {
				el.style.setProperty(
					"--bdr-move-col-width",
					`${moveColWidth(this.plugin.settings.showArrows)}px`
				);
			} else {
				el.style.removeProperty("--bdr-move-col-width");
			}
		}
		if (columnMode) {
			this.widenForColumn();
		} else {
			this.restoreColumnWidths();
		}
		// Remove artifacts of the other mode.
		scope
			.querySelectorAll(columnMode ? ".bdr-pill" : ".bdr-move-td")
			.forEach((el) => el.remove());

		const rowElements = new Set((this.view.rows ?? []).map((r) => r.el));
		scope
			.querySelectorAll(columnMode ? ".bdr-move-td" : ".bdr-pill")
			.forEach((controls) => {
				if (controls.classList.contains("bdr-move-th")) return;
				const row = controls.parentElement;
				if (!row || !rowElements.has(row as HTMLElement)) controls.remove();
			});

		if (columnMode) this.injectMoveHeader();

		for (const item of this.view.rows ?? []) {
			const rowEl = item.el;
			if (!rowEl.isConnected) continue;
			const groupIndex = this.findGroupIndex(rowEl);
			if (groupIndex < 0) continue;
			let controlsHost: HTMLElement;
			let buttonHost: HTMLElement;
			if (columnMode) {
				let cell = rowEl.querySelector(":scope > .bdr-move-td") as HTMLElement | null;
				if (!cell) {
					cell = this.doc.createElement("div");
					cell.className = "bases-td bdr-move-td";
					cell.style.setProperty("inset-inline-start", "0px");
					rowEl.insertBefore(cell, rowEl.firstChild);
				}
				cell.style.width = `${moveColWidth(this.plugin.settings.showArrows)}px`;
				let wrap = cell.querySelector(":scope > .bdr-move-controls") as HTMLElement | null;
				if (!wrap) {
					wrap = this.doc.createElement("div");
					wrap.className = "bdr-move-controls";
					cell.appendChild(wrap);
				}
				controlsHost = cell;
				buttonHost = wrap;
			} else {
				let pill = rowEl.querySelector(":scope > .bdr-pill") as HTMLElement | null;
				if (!pill) {
					pill = this.doc.createElement("div");
					pill.className = "bdr-pill";
					rowEl.appendChild(pill);
				} else if (rowEl.lastElementChild !== pill) {
					rowEl.appendChild(pill);
				}
				controlsHost = pill;
				buttonHost = pill;
			}
			controlsHost.dataset.path = item.entry.file.path;
			controlsHost.dataset.group = String(groupIndex);
			const { grip, up, down } = this.ensurePillButtons(buttonHost);
			const groupEntries = this.view.data?.groupedData?.[groupIndex]?.entries ?? [];
			const index = groupEntries.findIndex((e) => e.file.path === item.entry.file.path);
			if (up) up.disabled = index <= 0;
			if (down) down.disabled = index < 0 || index >= groupEntries.length - 1;
			grip.setAttribute("aria-label", `Drag to reorder ${item.entry.file.basename}`);
			if (this.pendingFocus) this.maybeRestoreFocus(controlsHost, item.entry.file.path);
		}
		if (columnMode) this.updateFrozenColumn();
		this.adjustSelectionOverlays();
	}

	private maybeRestoreFocus(pill: HTMLElement, path: string): void {
		if (!this.pendingFocus) return;
		const separator = this.pendingFocus.lastIndexOf("|");
		const focusPath = this.pendingFocus.slice(0, separator);
		const action = this.pendingFocus.slice(separator + 1);
		if (focusPath !== path) return;
		this.pendingFocus = null;
		const selector = action === "up" ? ".bdr-move-up" : action === "down" ? ".bdr-move-down" : ".bdr-grip";
		const button = pill.querySelector(selector) as HTMLElement | null;
		button?.focus({ preventScroll: true });
	}

	private scheduleInject(): void {
		if (this.stopped || this.injectQueued) return;
		this.injectQueued = true;
		// Timer instead of rAF so injection also runs while the window is occluded.
		this.injectRaf = this.win.setTimeout(() => {
			this.injectQueued = false;
			this.injectRaf = 0;
			this.injectControls();
		}, 16);
	}

	private registerContainerEvents(): void {
		const container = this.view.containerEl;
		const win = this.win;

		const scrollTarget = this.view.scrollEl ?? container;
		this.registerDomEvent(scrollTarget, "scroll", () => {
			this.updateFrozenColumn();
			// Row recycling on scroll arrives via DOM mutations, which the
			// observer injects synchronously; no timer needed here.
		});
		this.registerDomEvent(win, "resize", () => this.scheduleInject());
		// Keyboard navigation moves/resizes the active-cell overlay in the
		// native handler (registered before ours, so it runs first in the
		// same dispatch). Adjust synchronously here so the corrected
		// position is what paints — no visible shift on each keypress.
		this.registerDomEvent(container, "keydown", () => {
			this.adjustSelectionOverlays();
		});

		this.registerDomEvent(container, "pointerdown", (ev: PointerEvent) => {
			const grip = (ev.target as HTMLElement | null)?.closest?.(".bdr-grip") as HTMLElement | null;
			if (!grip || !container.contains(grip) || ev.button !== 0) return;
			const pill = this.controlsElFor(grip);
			const located = pill ? this.locateRow(pill) : null;
			if (!located) return;
			ev.preventDefault();
			this.drag = {
				sourcePath: located.entry.file.path,
				groupIndex: located.groupIndex,
				pointerId: ev.pointerId,
				startX: ev.clientX,
				startY: ev.clientY,
				lastX: ev.clientX,
				lastY: ev.clientY,
				gripEl: grip,
				scroller: this.view.scrollEl ?? findScroller(container),
				targetPath: null,
				targetRow: null,
				after: false,
				raf: 0,
				win,
			};
			try {
				grip.setPointerCapture(ev.pointerId);
			} catch {
				/* best-effort */
			}
			located.rowEl.classList.add("bdr-drag-source");
			grip.classList.add("is-dragging");
			this.drag.raf = win.requestAnimationFrame(() => this.trackDrag());
		});

		this.registerDomEvent(container, "click", (ev: MouseEvent) => {
			const target = ev.target as HTMLElement | null;
			if (!target) return;
			const up = target.closest(".bdr-move-up") as HTMLElement | null;
			const down = target.closest(".bdr-move-down") as HTMLElement | null;
			if (!up && !down) return;
			const button = up ?? down;
			const pill = button ? this.controlsElFor(button) : null;
			const located = pill ? this.locateRow(pill) : null;
			if (!located) return;
			ev.preventDefault();
			this.moveByOne(located.groupIndex, located.entry.file.path, up ? -1 : 1, up ? "up" : "down");
		});

		this.registerDomEvent(container, "keydown", (ev: KeyboardEvent) => {
			const grip = (ev.target as HTMLElement | null)?.closest?.(".bdr-grip") as HTMLElement | null;
			if (!grip || !["ArrowUp", "ArrowDown"].includes(ev.key)) return;
			const pill = this.controlsElFor(grip);
			const located = pill ? this.locateRow(pill) : null;
			if (!located) return;
			ev.preventDefault();
			const upKey = ev.key === "ArrowUp";
			this.moveByOne(
				located.groupIndex,
				located.entry.file.path,
				upKey ? -1 : 1,
				this.plugin.settings.showArrows ? (upKey ? "up" : "down") : "grip"
			);
		});

		this.registerDomEvent(container, "contextmenu", (ev: MouseEvent) => {
			const target = ev.target as HTMLElement | null;
			if (!target) return;
			const pill = this.controlsElFor(target);
			if (!pill || !container.contains(pill)) return;
			const located = this.locateRow(pill);
			if (!located) return;
			ev.preventDefault();
			new Menu()
				.addItem((item) =>
					item
						.setTitle("Reset manual order for this group")
						.setIcon("rotate-ccw")
						.onClick(() => void this.resetGroup(located.groupIndex))
				)
				.addItem((item) =>
					item
						.setTitle("Reset manual order for the whole view")
						.setIcon("rotate-ccw")
						.onClick(() => void this.resetAll())
				)
				.showAtMouseEvent(ev);
		});

		this.registerDomEvent(win, "pointermove", (ev: PointerEvent) => {
			if (!this.drag || ev.pointerId !== this.drag.pointerId) return;
			this.drag.lastX = ev.clientX;
			this.drag.lastY = ev.clientY;
			this.updateDropTarget(ev.clientX, ev.clientY);
		});
		this.registerDomEvent(win, "pointerup", (ev: PointerEvent) => {
			if (!this.drag || ev.pointerId !== this.drag.pointerId) return;
			const { sourcePath, groupIndex } = this.drag;
			this.updateDropTarget(ev.clientX, ev.clientY);
			const targetPath = this.drag?.targetPath ?? null;
			const after = this.drag?.after ?? false;
			this.endDrag();
			if (targetPath) {
				void this.commitMove(groupIndex, sourcePath, targetPath, after, `${sourcePath}|grip`);
			}
		});
		this.registerDomEvent(win, "pointercancel", () => this.endDrag());
		this.registerDomEvent(win, "blur", () => this.endDrag());
		this.registerDomEvent(win, "keydown", (ev: KeyboardEvent) => {
			if (this.drag && ev.key === "Escape") {
				ev.preventDefault();
				this.endDrag();
			}
		});
	}

	private trackDrag(): void {
		const drag = this.drag;
		if (!drag) return;
		scrollNearEdge(drag.scroller, drag.lastX, drag.lastY);
		this.updateDropTarget(drag.lastX, drag.lastY);
		drag.raf = drag.win.requestAnimationFrame(() => this.trackDrag());
	}

	private updateDropMarker(rowEl: HTMLElement, after: boolean): void {
		const rect = rowEl.getBoundingClientRect();
		const clip = this.drag?.scroller?.getBoundingClientRect() ?? this.view.containerEl.getBoundingClientRect();
		const left = Math.max(rect.left, clip.left);
		const right = Math.min(rect.right, clip.right);
		this.marker.hidden = false;
		this.marker.style.left = `${left}px`;
		this.marker.style.width = `${Math.max(0, right - left)}px`;
		this.marker.style.top = `${(after ? rect.bottom : rect.top) - 1}px`;
	}

	private updateDropTarget(x: number, y: number): void {
		const drag = this.drag;
		if (!drag) return;
		if (Math.max(Math.abs(x - drag.startX), Math.abs(y - drag.startY)) < 4) {
			drag.targetPath = null;
			drag.targetRow = null;
			this.marker.hidden = true;
			return;
		}
		let found: ReturnType<TableReorderPatch["locateRow"]> = null;
		for (const el of this.doc.elementsFromPoint(x, y)) {
			if (el === this.marker || this.marker.contains(el as Node)) continue;
			found = this.locateRow(el as Element);
			if (found) break;
		}
		if (!found || found.entry.file.path === drag.sourcePath || found.groupIndex !== drag.groupIndex) {
			drag.targetPath = null;
			drag.targetRow = null;
			this.marker.hidden = true;
			return;
		}
		const rect = found.rowEl.getBoundingClientRect();
		drag.after = y >= rect.top + rect.height / 2;
		drag.targetPath = found.entry.file.path;
		drag.targetRow = found.rowEl;
		this.updateDropMarker(found.rowEl, drag.after);
	}

	private endDrag(): void {
		const drag = this.drag;
		if (!drag) return;
		this.drag = null;
		drag.win.cancelAnimationFrame(drag.raf);
		this.marker.hidden = true;
		this.view.containerEl
			.querySelectorAll(".bdr-drag-source")
			.forEach((el) => el.classList.remove("bdr-drag-source"));
		drag.gripEl.classList.remove("is-dragging");
		try {
			if (drag.gripEl.hasPointerCapture(drag.pointerId)) {
				drag.gripEl.releasePointerCapture(drag.pointerId);
			}
		} catch {
			/* ignore */
		}
	}

	private moveByOne(groupIndex: number, path: string, dir: number, focusAction: string): void {
		const entries = this.view.data?.groupedData?.[groupIndex]?.entries ?? [];
		const index = entries.findIndex((e) => e.file.path === path);
		const target = entries[index + dir];
		if (!target) return;
		void this.commitMove(groupIndex, path, target.file.path, dir > 0, `${path}|${focusAction}`);
	}

	private async commitMove(
		groupIndex: number,
		source: string,
		target: string,
		after: boolean,
		focusKey: string | null
	): Promise<void> {
		const displayed = this.view.data?.groupedData?.[groupIndex]?.entries ?? [];
		const plan = planGroupMove(displayed, source, target, after);
		if (!plan) return;
		this.pendingFocus = focusKey;
		// Deliberately do NOT call view.clearSelectedCells() here: despite
		// the name it nulls out every property in the selected cell range,
		// which erased a just-checked `now` checkbox on reorder.
		try {
			if (this.mode === "rank") {
				this.optimistic.set(signatureOf(displayed.map(entryPath)), plan.newPaths);
			} else if (!this.isViewWritable()) {
				new Notice(
					"Drag to Reorder: view-only order needs a saved .base file. Switch the built-in table storage to “Rank property” in plugin settings, or open the base as a file.",
					7000
				);
				return;
			}
			applyManualSortToView(this.view.config, this.mode, this.rankProp);
			await persistGroupOrder({
				app: this.plugin.app,
				mode: this.mode,
				rankProp: this.rankProp,
				config: this.view.config,
				allPaths: (this.view.data?.data ?? []).map(entryPath),
				orderedEntries: plan.orderedEntries,
				newPaths: plan.newPaths,
			});
		} catch (error) {
			console.error("[bases-drag-reorder] reorder failed", error);
			new Notice("Drag to Reorder: could not save the new order.", 5000);
			this.pendingFocus = null;
			return;
		}
		if (!this.stopped) this.scheduleRefreshAfterCommit();
	}

	private async resetGroup(groupIndex: number): Promise<void> {
		try {
			if (this.mode === "rank") {
				const entries = this.view.data?.groupedData?.[groupIndex]?.entries ?? [];
				this.optimistic.delete(signatureOf(entries.map(entryPath)));
				await clearRanks(this.plugin.app, entries, this.rankProp);
				removeManualRankSort(this.view.config, this.rankProp);
			} else {
				this.view.config.set(VIEW_ORDER_KEY, null);
			}
		} catch (error) {
			console.error("[bases-drag-reorder] reset failed", error);
			new Notice("Drag to Reorder: could not reset the order.", 5000);
			return;
		}
		this.scheduleRefreshAfterCommit();
	}

	private async resetAll(): Promise<void> {
		try {
			if (this.mode === "rank") {
				this.optimistic.clear();
				await clearRanks(this.plugin.app, this.view.data?.data ?? [], this.rankProp);
				removeManualRankSort(this.view.config, this.rankProp);
			} else {
				this.view.config.set(VIEW_ORDER_KEY, null);
			}
		} catch (error) {
			console.error("[bases-drag-reorder] reset failed", error);
			new Notice("Drag to Reorder: could not reset the order.", 5000);
			return;
		}
		this.scheduleRefreshAfterCommit();
	}
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

function viewOptions(plugin: BasesDragReorderPlugin): BasesAllOptions[] {
	return [
		{
			type: "group",
			displayName: "Manual order",
			items: [
				{
					type: "dropdown",
					key: "mode",
					displayName: "Order storage",
					default: "rank",
					options: {
						rank: "Rank property on each note",
						view: "This view only (stored in the .base file)",
					},
				},
				{
					type: "text",
					key: "rankProperty",
					displayName: "Rank property",
					default: sanitizeRankProperty(plugin.settings.rankProperty) || DEFAULT_RANK_PROPERTY,
					placeholder: DEFAULT_RANK_PROPERTY,
				},
				{
					type: "toggle",
					key: "showArrows",
					displayName: "Show up/down buttons",
					default: true,
				},
				{
					type: "toggle",
					key: "showHint",
					displayName: "Show hint line",
					default: true,
				},
			],
		},
	];
}

class BasesDragReorderSettingTab extends PluginSettingTab {
	private plugin: BasesDragReorderPlugin;

	constructor(app: App, plugin: BasesDragReorderPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl("h2", { text: "Drag to Reorder for Bases" });
		containerEl.createDiv({
			cls: "setting-item-description",
			text: "Adds a Move grip (with ↑/↓ buttons) to every row of the built-in Bases table view, and a dedicated “Drag reorder table” view you can add to any base. Dragging reorders notes within their group. Disable any other Bases row-order plugin to avoid duplicate handles.",
		});

		new Setting(containerEl)
			.setName("Built-in table: order storage")
			.setDesc(
				"Rank property writes a number (10, 20, 30…) into each note's frontmatter, so sorting any view by that property shows the same order. View-only stores the order inside the .base file and touches no notes."
			)
			.addDropdown((dropdown) =>
				dropdown
					.addOption("rank", "Rank property on each note")
					.addOption("view", "View only (in the .base file)")
					.setValue(this.plugin.settings.tableStorage)
					.onChange(async (value) => {
						this.plugin.settings.tableStorage = value === "view" ? "view" : "rank";
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Rank property")
			.setDesc("Frontmatter property used when order storage is “Rank property”. The dedicated view can override this per view.")
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_RANK_PROPERTY)
					.setValue(this.plugin.settings.rankProperty)
					.onChange(async (value) => {
						this.plugin.settings.rankProperty = sanitizeRankProperty(value);
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Move controls in built-in table")
			.setDesc(
				"Hover pill: grip/↑/↓ appear at the right edge of the hovered row (desktop). Always-visible pill: same pill on every row. Dedicated column: a real first “Move” column with grip/↑/↓ in every row — best on touch devices, where there is no hover."
			)
			.addDropdown((dropdown) =>
				dropdown
					.addOption("pill-hover", "Hover pill")
					.addOption("pill-always", "Always-visible pill")
					.addOption("column", "Dedicated Move column")
					.setValue(this.plugin.settings.tableMoveStyle)
					.onChange(async (value) => {
						this.plugin.settings.tableMoveStyle =
							value === "pill-always" || value === "column" ? value : "pill-hover";
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Show up/down buttons")
			.setDesc(
				"Show ↑ and ↓ buttons next to the drag grip, on every device. When off, the Move column shrinks to grip-only — useful on mobile to save horizontal space."
			)
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.showArrows).onChange(async (value) => {
					this.plugin.settings.showArrows = value;
					await this.plugin.saveSettings();
				})
			);
	}
}

export default class BasesDragReorderPlugin extends Plugin {
	settings: BasesDragReorderSettings = { ...DEFAULT_SETTINGS };
	private tablePatches = new Map<unknown, TableReorderPatch>();
	private tablePatchWarned = false;

	async onload(): Promise<void> {
		await this.loadSettings();

		let registered = false;
		try {
			registered = this.registerBasesView(VIEW_TYPE_ID, {
				name: "Drag reorder table",
				icon: "grip-vertical",
				factory: (controller: QueryController, containerEl: HTMLElement) =>
					new DragReorderView(controller, containerEl, this),
				options: () => viewOptions(this),
			});
		} catch (error) {
			console.warn("[bases-drag-reorder] could not register dedicated view", error);
		}
		if (!registered) {
			new Notice(
				"Drag to Reorder for Bases: the dedicated view could not be registered (is the core Bases plugin enabled?). The built-in table handles may still work.",
				6000
			);
		}

		this.addSettingTab(new BasesDragReorderSettingTab(this.app, this));
		this.attachTablePatching();
	}

	onunload(): void {
		for (const patch of [...this.tablePatches.values()]) {
			patch.stop(true);
		}
		this.tablePatches.clear();
	}

	async loadSettings(): Promise<void> {
		const data = (await this.loadData()) as Partial<BasesDragReorderSettings> | null;
		this.settings = { ...DEFAULT_SETTINGS, ...(data ?? {}) };
		this.settings.rankProperty = sanitizeRankProperty(this.settings.rankProperty);
		if (this.settings.tableStorage !== "view" && this.settings.tableStorage !== "rank") {
			this.settings.tableStorage = DEFAULT_SETTINGS.tableStorage;
		}
		const validStyles: TableMoveStyle[] = ["pill-hover", "pill-always", "column"];
		if (!validStyles.includes(this.settings.tableMoveStyle)) {
			// Migrate the pre-1.1 pillVisibility setting.
			this.settings.tableMoveStyle =
				data?.pillVisibility === "always" ? "pill-always" : "pill-hover";
		}
		this.settings.pillVisibility = this.settings.tableMoveStyle === "pill-always" ? "always" : "hover";
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		for (const patch of this.tablePatches.values()) {
			patch.refresh();
		}
	}

	private attachTablePatching(): void {
		// The core Bases table registration only exists once bases has
		// initialized, which is guaranteed by layout-ready time. Wrapping the
		// factory at plugin-load time can therefore miss it entirely (tables
		// that already existed still get patched via attachExisting below).
		this.app.workspace.onLayoutReady(() => {
			try {
				const appAny = this.app as unknown as {
					internalPlugins?: {
						getPluginById?: (id: string) => { instance?: { getRegistration?: (id: string) => unknown } } | null;
					};
				};
				const core = appAny.internalPlugins?.getPluginById?.("bases")?.instance;
				const registration = core?.getRegistration?.("table") as
					| { factory?: (...args: unknown[]) => unknown }
					| undefined;
				if (!registration || typeof registration.factory !== "function") {
					if (!this.tablePatchWarned) {
						this.tablePatchWarned = true;
						console.warn(
							"[bases-drag-reorder] core Bases table registration not found; built-in table handles are disabled. The dedicated Drag reorder table view still works."
						);
					}
					return;
				}
				const originalFactory = registration.factory;
				const wrappedFactory = (...args: unknown[]) => {
					const view = originalFactory(...args);
					try {
						this.attachTablePatch(view);
					} catch (error) {
						console.warn("[bases-drag-reorder] could not attach to a table view", error);
					}
					return view;
				};
				registration.factory = wrappedFactory;
				this.register(() => {
					if (registration.factory === wrappedFactory) {
						registration.factory = originalFactory;
					}
				});

				this.app.workspace.iterateAllLeaves((leaf) => {
					try {
						this.attachExisting(leaf.view as unknown, new Set());
					} catch (error) {
						console.warn("[bases-drag-reorder] attachExisting failed for a leaf", error);
					}
				});
			} catch (error) {
				console.warn("[bases-drag-reorder] built-in table patch unavailable", error);
			}
		});
	}

	private attachTablePatch(view: unknown): void {
		if (!view || typeof view !== "object") return;
		const candidate = view as InternalTableView;
		if (candidate.type !== "table" || !candidate.containerEl) return;
		if (this.tablePatches.has(view)) return;
		const patch = new TableReorderPatch(candidate, this);
		patch.onStopped = () => {
			this.tablePatches.delete(view);
		};
		this.tablePatches.set(view, patch);
		patch.load();
	}

	private attachExisting(component: unknown, seen: Set<unknown>): void {
		if (!component || typeof component !== "object" || seen.has(component)) return;
		seen.add(component);
		const comp = component as Record<string, unknown>;
		const controller = comp.controller as Record<string, unknown> | undefined;
		const controllerView = controller?.view as { type?: string } | undefined;
		if (controllerView?.type === "table") this.attachTablePatch(controllerView);
		if (comp.type === "table") this.attachTablePatch(component);
		if (Array.isArray(comp._children)) {
			for (const child of comp._children) this.attachExisting(child, seen);
		}
		if (comp.previewMode) this.attachExisting(comp.previewMode, seen);
		if (comp.renderer) this.attachExisting(comp.renderer, seen);
	}
}
