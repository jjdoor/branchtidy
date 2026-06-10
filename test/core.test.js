'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { selectBranches, parseDuration, ageDays } = require('../src/core.js');

// A fixed "now" so the vectors are deterministic. 2024-06-10T00:00:00Z in ms.
const NOW = 1717977600000;
const DAY = 86400000;
const daysAgo = (n) => NOW - n * DAY;

// Shared selection vectors. The Python port (tests/test_core.py) runs this exact
// same table so both languages are proven to agree on every selection decision.
//
// Each vector: { name, branches, policy, toDelete, toKeep }
// branch = {name, lastCommitMs, merged, isProtected, isCurrent}
// policy = {staleMs, mergedOnly, protected}
const STALE_90D = 90 * DAY;

const VECTORS = [
  {
    name: 'protected branch is always kept',
    branches: [{ name: 'main', lastCommitMs: daysAgo(400), merged: false, isProtected: true, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [],
    toKeep: [{ name: 'main', reason: 'protected' }],
  },
  {
    name: 'current branch is always kept (even if stale + merged)',
    branches: [{ name: 'feature/now', lastCommitMs: daysAgo(400), merged: true, isProtected: false, isCurrent: true }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [],
    toKeep: [{ name: 'feature/now', reason: 'current' }],
  },
  {
    name: 'current takes priority over protected reason',
    branches: [{ name: 'develop', lastCommitMs: daysAgo(10), merged: false, isProtected: true, isCurrent: true }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: ['develop'] },
    toDelete: [],
    toKeep: [{ name: 'develop', reason: 'current' }],
  },
  {
    name: 'policy.protected list shields a branch by name',
    branches: [{ name: 'release/v2', lastCommitMs: daysAgo(300), merged: true, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: ['release/v2'] },
    toDelete: [],
    toKeep: [{ name: 'release/v2', reason: 'protected' }],
  },
  {
    name: 'merged branch is deleted with reason merged',
    branches: [{ name: 'feature/login', lastCommitMs: daysAgo(2), merged: true, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [{ name: 'feature/login', reason: 'merged' }],
    toKeep: [],
  },
  {
    name: 'unmerged but stale branch is deleted with day count',
    branches: [{ name: 'feature/old', lastCommitMs: daysAgo(200), merged: false, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [{ name: 'feature/old', reason: 'stale 200d' }],
    toKeep: [],
  },
  {
    name: 'unmerged recent branch is kept as active',
    branches: [{ name: 'feature/wip', lastCommitMs: daysAgo(5), merged: false, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [],
    toKeep: [{ name: 'feature/wip', reason: 'active' }],
  },
  {
    name: 'boundary: exactly at staleMs is KEPT (strict greater-than)',
    branches: [{ name: 'feature/edge', lastCommitMs: NOW - STALE_90D, merged: false, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [],
    toKeep: [{ name: 'feature/edge', reason: 'active' }],
  },
  {
    name: 'boundary: one ms past staleMs is deleted (stale 90d)',
    branches: [{ name: 'feature/edge2', lastCommitMs: NOW - STALE_90D - 1, merged: false, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [{ name: 'feature/edge2', reason: 'stale 90d' }],
    toKeep: [],
  },
  {
    name: 'mergedOnly: stale-but-unmerged is KEPT (active)',
    branches: [{ name: 'feature/stale', lastCommitMs: daysAgo(300), merged: false, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: true, protected: [] },
    toDelete: [],
    toKeep: [{ name: 'feature/stale', reason: 'active' }],
  },
  {
    name: 'mergedOnly: merged branch still deleted',
    branches: [{ name: 'feature/done', lastCommitMs: daysAgo(1), merged: true, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: true, protected: [] },
    toDelete: [{ name: 'feature/done', reason: 'merged' }],
    toKeep: [],
  },
  {
    name: 'future-dated commit clamps age to 0 and is kept active',
    branches: [{ name: 'feature/clock-skew', lastCommitMs: NOW + 10 * DAY, merged: false, isProtected: false, isCurrent: false }],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [],
    toKeep: [{ name: 'feature/clock-skew', reason: 'active' }],
  },
  {
    name: 'mixed repo: protected, current, merged, stale, active together',
    branches: [
      { name: 'main', lastCommitMs: daysAgo(1), merged: false, isProtected: true, isCurrent: false },
      { name: 'feature/current', lastCommitMs: daysAgo(1), merged: false, isProtected: false, isCurrent: true },
      { name: 'feature/merged', lastCommitMs: daysAgo(3), merged: true, isProtected: false, isCurrent: false },
      { name: 'feature/ancient', lastCommitMs: daysAgo(365), merged: false, isProtected: false, isCurrent: false },
      { name: 'feature/fresh', lastCommitMs: daysAgo(2), merged: false, isProtected: false, isCurrent: false },
    ],
    policy: { staleMs: STALE_90D, mergedOnly: false, protected: [] },
    toDelete: [
      { name: 'feature/merged', reason: 'merged' },
      { name: 'feature/ancient', reason: 'stale 365d' },
    ],
    toKeep: [
      { name: 'main', reason: 'protected' },
      { name: 'feature/current', reason: 'current' },
      { name: 'feature/fresh', reason: 'active' },
    ],
  },
];

for (const v of VECTORS) {
  test(`selectBranches: ${v.name}`, () => {
    const got = selectBranches(v.branches, v.policy, NOW);
    assert.deepEqual(got.toDelete, v.toDelete);
    assert.deepEqual(got.toKeep, v.toKeep);
  });
}

test('parseDuration: units and bare-number default', () => {
  assert.equal(parseDuration('90d'), 90 * DAY);
  assert.equal(parseDuration('2w'), 14 * DAY);
  assert.equal(parseDuration('12h'), 12 * 3600000);
  assert.equal(parseDuration('30m'), 30 * 60000);
  assert.equal(parseDuration('45s'), 45 * 1000);
  assert.equal(parseDuration('7'), 7 * DAY); // bare number = days
  assert.equal(parseDuration('1.5d'), Math.floor(1.5 * DAY));
  assert.equal(parseDuration(3), 3 * DAY); // numeric input = days
});

test('parseDuration: rejects garbage', () => {
  assert.throws(() => parseDuration('soon'));
  assert.throws(() => parseDuration('10y'));
  assert.throws(() => parseDuration(''));
  assert.throws(() => parseDuration(-5));
});

test('ageDays: floored whole days, future clamps to 0', () => {
  assert.equal(ageDays(daysAgo(10), NOW), 10);
  assert.equal(ageDays(NOW - (5 * DAY + 1000), NOW), 5); // floors partial day
  assert.equal(ageDays(NOW, NOW), 0);
  assert.equal(ageDays(NOW + 5 * DAY, NOW), 0); // future → 0
});
