import { test } from "node:test";
import assert from "node:assert/strict";
import {
	movePath,
	sortByRank,
	sortBySavedOrder,
	mergeGroupIntoSavedOrder,
	sanitizeRankProperty,
	rankForIndex,
	isManualOrderActive,
	planSortForManualOrder,
	removeRankFromSorts,
} from "../src/order.ts";

test("movePath moves before and after", () => {
	assert.deepEqual(movePath(["a", "b", "c"], "c", "a", false), ["c", "a", "b"]);
	assert.deepEqual(movePath(["a", "b", "c"], "a", "c", true), ["b", "c", "a"]);
	assert.deepEqual(movePath(["a", "b", "c"], "a", "b", true), ["b", "a", "c"]);
});

test("movePath returns null for no-ops", () => {
	assert.equal(movePath(["a", "b"], "a", "a", true), null);
	assert.equal(movePath(["a", "b"], "a", "b", false), null);
	assert.equal(movePath(["a", "b"], "a", "missing", true), null);
	assert.equal(movePath(["a", "b"], "missing", "a", true), null);
});

test("sortByRank puts missing ranks last and is stable", () => {
	const items = [
		{ id: "a", rank: Number.NaN },
		{ id: "b", rank: 20 },
		{ id: "c", rank: 10 },
		{ id: "d", rank: Number.NaN },
		{ id: "e", rank: 10 },
	];
	assert.deepEqual(sortByRank(items, (i) => i.rank).map((i) => i.id), ["c", "e", "b", "a", "d"]);
});

test("sortBySavedOrder puts unlisted last", () => {
	const items = ["x", "a", "y", "b"];
	assert.deepEqual(sortBySavedOrder(items, (p) => p, ["b", "a"]), ["b", "a", "x", "y"]);
});

test("mergeGroupIntoSavedOrder keeps other slots", () => {
	const saved = ["g1a", "other1", "g1b", "hidden", "other2"];
	const all = ["g1a", "g1b", "other1", "other2"];
	assert.deepEqual(
		mergeGroupIntoSavedOrder(saved, all, ["g1b", "g1a"]),
		["g1b", "other1", "g1a", "other2"]
	);
});

test("sanitizeRankProperty", () => {
	assert.equal(sanitizeRankProperty("rank"), "rank");
	assert.equal(sanitizeRankProperty("note.rank"), "rank");
	assert.equal(sanitizeRankProperty("  my order  "), "my order");
	assert.equal(sanitizeRankProperty(""), "rank");
	assert.equal(sanitizeRankProperty("a:b"), "rank");
	assert.equal(sanitizeRankProperty("a.b"), "rank");
	assert.equal(sanitizeRankProperty(null), "rank");
});

test("rankForIndex leaves gaps for manual edits", () => {
	assert.equal(rankForIndex(0), 10);
	assert.equal(rankForIndex(2), 30);
});

test("rank mode puts rank first and keeps existing sorts as tie-breakers", () => {
	const existing = [{ property: "note.status", direction: "ASC" }];
	assert.deepEqual(planSortForManualOrder("rank", existing, "note.rank"), {
		action: "add-rank-sort",
		nextSort: [
			{ property: "note.rank", direction: "ASC" },
			{ property: "note.status", direction: "ASC" },
		],
	});
	assert.equal(
		planSortForManualOrder("rank", [{ property: "note.rank", direction: "ASC" }], "note.rank").action,
		"none"
	);
	assert.equal(
		planSortForManualOrder("rank", [{ property: "rank", direction: "ASC" }], "note.rank").action,
		"none"
	);
});

test("rank mode replaces a descending rank sort with ascending", () => {
	const sort = planSortForManualOrder("rank", [{ property: "note.rank", direction: "DESC" }], "note.rank");
	assert.equal(sort.action, "add-rank-sort");
	assert.deepEqual(sort.nextSort, [{ property: "note.rank", direction: "ASC" }]);
});

test("view mode clears an existing sort and keeps none", () => {
	const existing = [{ property: "file.name", direction: "ASC" }];
	assert.deepEqual(planSortForManualOrder("view", existing, "note.rank"), {
		action: "clear-sort",
		nextSort: null,
	});
	assert.equal(planSortForManualOrder("view", [], "note.rank").action, "none");
});

test("manual order is active with no sort or a leading ascending rank sort", () => {
	assert.equal(isManualOrderActive("rank", [], "note.rank"), true);
	assert.equal(isManualOrderActive("rank", [{ property: "note.rank", direction: "ASC" }], "note.rank"), true);
	assert.equal(isManualOrderActive("rank", [{ property: "rank", direction: "ASC" }], "note.rank"), true);
	assert.equal(isManualOrderActive("rank", [{ property: "file.name", direction: "ASC" }], "note.rank"), false);
	assert.equal(isManualOrderActive("rank", [{ property: "note.rank", direction: "DESC" }], "note.rank"), false);
	assert.equal(isManualOrderActive("view", [], "note.rank"), true);
	assert.equal(isManualOrderActive("view", [{ property: "file.name", direction: "ASC" }], "note.rank"), false);
});

test("removeRankFromSorts removes only the rank property", () => {
	const sorts = [
		{ property: "note.rank", direction: "ASC" },
		{ property: "note.status", direction: "ASC" },
	];
	assert.deepEqual(removeRankFromSorts(sorts, "note.rank"), [{ property: "note.status", direction: "ASC" }]);
	assert.deepEqual(
		removeRankFromSorts([{ property: "rank", direction: "ASC" }], "note.rank"),
		[]
	);
	assert.equal(removeRankFromSorts([{ property: "file.name", direction: "ASC" }], "note.rank"), null);
});
