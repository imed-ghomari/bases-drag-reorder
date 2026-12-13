import { test } from "node:test";
import assert from "node:assert/strict";
import {
	movePath,
	sortByRank,
	sortBySavedOrder,
	mergeGroupIntoSavedOrder,
	sanitizeRankProperty,
	rankForIndex,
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
