import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { FACTORS, RSM_FACTORS, runDesign, toCsv } from '../doe/catapult-doe.js';
import {
  fullFactorial2, fractionalFactorial2, boxBehnken, withCentrePoints
} from '../doe/designs.js';

test('standalone HTML obeys offline, zero-network, zero-storage security claims', () => {
  const html = readFileSync('standalone/digital-catapult.html', 'utf8');
  assert.ok(html.includes('<style>'), 'expected inlined <style>');
  assert.ok(html.includes('<script>'), 'expected inlined classic <script>');
  assert.ok(!/<script[^>]*\bsrc=/i.test(html), 'external script src survived inlining');
  assert.ok(!/<link[^>]*stylesheet/i.test(html), 'external stylesheet link survived inlining');
  assert.ok(!/type="module"/i.test(html), 'ES module script breaks file:// loading');
  assert.ok(!/https?:\/\//i.test(html), 'external URL found in standalone bundle');
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/.test(html), 'network API found in standalone bundle');
  assert.ok(!/localStorage|sessionStorage|indexedDB|document\.cookie/.test(html), 'browser storage API found in standalone bundle');
});

test('all committed course CSVs match seeded generator output byte-for-byte', () => {
  const cases = [
    ['course/data/phase1-screening-2^(5-2).csv', () => fractionalFactorial2(5, ['D=AB', 'E=AC']), FACTORS, 3, 1001],
    ['course/data/phase2-resolutionV-2^(5-1).csv', () => withCentrePoints(fractionalFactorial2(5, ['E=ABCD']), 4), FACTORS, 3, 2002],
    ['course/data/phase3-box-behnken.csv', () => boxBehnken(3), RSM_FACTORS, 15, 3003],
    ['course/data/full-factorial-2^5.csv', () => fullFactorial2(5), FACTORS, 3, 4004],
    ['course/data/full-factorial-2^5-plus-4cp.csv', () => withCentrePoints(fullFactorial2(5), 4), FACTORS, 3, 4004],
    ['course/data-n1/phase1-screening-2^(5-2).csv', () => fractionalFactorial2(5, ['D=AB', 'E=AC']), FACTORS, 1, 1001],
    ['course/data-n1/phase2-resolutionV-2^(5-1).csv', () => withCentrePoints(fractionalFactorial2(5, ['E=ABCD']), 4), FACTORS, 1, 2002],
    ['course/data-n1/phase3-box-behnken.csv', () => boxBehnken(3), RSM_FACTORS, 1, 3003],
    ['course/data-n1/full-factorial-2^5.csv', () => fullFactorial2(5), FACTORS, 1, 4004],
    ['course/data-n1/full-factorial-2^5-plus-4cp.csv', () => withCentrePoints(fullFactorial2(5), 4), FACTORS, 1, 4004]
  ];

  for (const [path, build, factors, replicates, seed] of cases) {
    const actual = readFileSync(path, 'utf8');
    const expected = toCsv(runDesign(build(), { factors, replicates, seed }).runs, factors) + '\n';
    assert.equal(actual, expected, `${path} drifted from seeded generator output`);
  }
});
