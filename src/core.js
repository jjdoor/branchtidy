'use strict';

/**
 * branchtidy core — pure branch-selection logic. No git, no fs, no clock, no
 * network. Everything here is a pure function of its arguments so the Node and
 * Python ports can be checked against the exact same input→output vectors.
 *
 * The one idea: given a snapshot of branches and a policy, decide which are safe
 * to delete and which to keep — and *why*. The reasons are the product. A
 * branch cleaner that deletes work you still wanted is worse than useless, so
 * the rule is "when unsure, KEEP", and protected / current branches are removed
 * from the candidate set before any staleness math runs.
 *
 * A branch is:
 *   { name, lastCommitMs, merged:bool, isProtected:bool, isCurrent:bool }
 * A policy is:
 *   { staleMs, mergedOnly:bool, protected:[names] }
 */

const DAY_MS = 86400000; // 24 * 60 * 60 * 1000

/**
 * Parse a human duration like "90d" / "2w" / "12h" into milliseconds.
 * Supported units: s, m, h, d, w (case-insensitive). A bare number is days.
 * Throws on garbage so the CLI can surface a clean error.
 *
 * @param {string|number} spec
 * @returns {number} milliseconds (integer)
 */
function parseDuration(spec) {
  if (typeof spec === 'number') {
    if (!isFinite(spec) || spec < 0) throw new Error(`invalid duration "${spec}"`);
    return Math.floor(spec * DAY_MS);
  }
  const s = String(spec).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*([smhdw]?)$/.exec(s);
  if (!m) throw new Error(`invalid duration "${spec}" (use e.g. 90d, 2w, 12h)`);
  const n = parseFloat(m[1]);
  const unit = m[2] || 'd';
  const mult = { s: 1000, m: 60000, h: 3600000, d: DAY_MS, w: 7 * DAY_MS }[unit];
  return Math.floor(n * mult);
}

/**
 * Whole-day age of a branch's last commit relative to `nowMs`, floored.
 * Negative (future-dated) ages clamp to 0. Pure integer math — no Date.
 *
 * @param {number} lastCommitMs
 * @param {number} nowMs
 * @returns {number} age in whole days
 */
function ageDays(lastCommitMs, nowMs) {
  const diff = nowMs - lastCommitMs;
  if (diff <= 0) return 0;
  return Math.floor(diff / DAY_MS);
}

/**
 * The heart of the tool. Split a list of branches into the ones safe to delete
 * and the ones to keep, each tagged with a human-readable reason.
 *
 * Rules, in priority order (first match wins per branch):
 *   1. current branch (HEAD)            → KEEP, reason "current"
 *   2. protected (flag or policy list)  → KEEP, reason "protected"
 *   3. mergedOnly mode:
 *        - merged                       → DELETE, reason "merged"
 *        - else                         → KEEP,   reason "active"
 *   4. default mode:
 *        - merged                       → DELETE, reason "merged"
 *        - age > staleMs                → DELETE, reason "stale <N>d"
 *        - else                         → KEEP,   reason "active"
 *
 * Note the staleness test is strict ">": a branch exactly at the threshold is
 * kept. Conservative on purpose.
 *
 * @param {Array<object>} branches
 * @param {{staleMs:number, mergedOnly?:boolean, protected?:string[]}} policy
 * @param {number} nowMs
 * @returns {{toDelete:Array<{name:string,reason:string}>, toKeep:Array<{name:string,reason:string}>}}
 */
function selectBranches(branches, policy, nowMs) {
  const staleMs = policy.staleMs;
  const mergedOnly = !!policy.mergedOnly;
  const protectedSet = new Set(policy.protected || []);

  const toDelete = [];
  const toKeep = [];

  for (const b of branches) {
    if (b.isCurrent) {
      toKeep.push({ name: b.name, reason: 'current' });
      continue;
    }
    if (b.isProtected || protectedSet.has(b.name)) {
      toKeep.push({ name: b.name, reason: 'protected' });
      continue;
    }
    if (b.merged) {
      toDelete.push({ name: b.name, reason: 'merged' });
      continue;
    }
    if (mergedOnly) {
      toKeep.push({ name: b.name, reason: 'active' });
      continue;
    }
    const age = ageDays(b.lastCommitMs, nowMs);
    if (nowMs - b.lastCommitMs > staleMs) {
      toDelete.push({ name: b.name, reason: `stale ${age}d` });
      continue;
    }
    toKeep.push({ name: b.name, reason: 'active' });
  }

  return { toDelete, toKeep };
}

module.exports = {
  DAY_MS,
  parseDuration,
  ageDays,
  selectBranches,
};
