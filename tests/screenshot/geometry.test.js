"use strict";

const assert = require("node:assert/strict");
const { planAxis, planTiles, calcOutputSize } = require("./.build/screenshot_geometry");

assert.deepEqual(planAxis(0, 400, 800, 0), [0], "single viewport without scrolling");
assert.deepEqual(planAxis(0, 2000, 800, 1200), [0, 800, 1200], "clamped final tile covers end");
assert.deepEqual(planAxis(300, 500, 800, 1200), [300], "element fits in one viewport after scrolling");
assert.deepEqual(planAxis(200, 1500, 800, 1200), [200, 1000], "tall element needs two tiles");
assert.deepEqual(planAxis(900, 300, 800, 600), [600], "start clamped to maxScroll");
assert.deepEqual(planAxis(-50, 400, 800, 1000), [0], "negative start clamped to 0");

const grid = planTiles({ x: 0, y: 0, w: 2200, h: 1700 }, { w: 1000, h: 800 }, 1200, 900, 20);
assert.equal(grid.length, 9, "3x3 grid for wide and tall page");
assert.deepEqual(grid[0], { x: 0, y: 0 });
assert.deepEqual(grid[grid.length - 1], { x: 1200, y: 900 });

assert.equal(planTiles({ x: 0, y: 0, w: 10000, h: 10000 }, { w: 100, h: 100 }, 9900, 9900, 10), null,
    "rejects tile count above maxTiles");
assert.equal(planTiles({ x: 0, y: 0, w: 0, h: 100 }, { w: 800, h: 600 }, 0, 0, 10), null,
    "rejects empty rect");

assert.deepEqual(calcOutputSize(500, 1000, 2, 2, 32767, 64_000_000), { w: 1000, h: 2000 });
assert.equal(calcOutputSize(20000, 1000, 2, 2, 32767, 64_000_000), null, "rejects side above maxSide");
assert.equal(calcOutputSize(10000, 10000, 1, 1, 32767, 64_000_000), null, "rejects pixels above maxPixels");

console.log("geometry unit tests passed");
