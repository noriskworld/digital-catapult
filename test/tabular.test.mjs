import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { FACTOR_BOUNDS, effectiveStopAngle } from '../constants.js';
import { simulateShot, makeRng } from '../physics.js';
import {
  centralComposite,
  rotatableAlpha,
  augmentWithCcd,
  maxFeasibleAlpha,
  checkAlphaFeasibility
} from '../doe/designs.js';
import {
  CODING_WINDOWS,
  FACTOR_KEYS,
  factorStats,
  convertStep1Value,
  autoMapHeaderless,
  inspectTabularText,
  buildConfigsFromTable,
  parseConfigCsv,
  validateDesignRows
} from '../io/tabular.js';
import * as browserAnalysis from '../doe/browser-analysis.js';

test('io/tabular.js has zero DOE/analysis/physics imports and is re-exported by browser-analysis.js', () => {
  const src = readFileSync('io/tabular.js', 'utf8');
  const imports = src.match(/^\s*(?:import|export)\b[^;\n]*from\s+['"][^'"]+['"]/gm) ?? [];
  assert.deepEqual(
    imports.map(line => line.match(/from\s+['"]([^'"]+)['"]/)[1]),
    ['../constants.js'],
    'io/tabular.js must import only from ../constants.js'
  );
  const codeOnly = src
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, "''");
  assert.ok(!/\bdocument\b|\bwindow\b|node:/.test(codeOnly),
    'io/tabular.js must stay pure (no DOM or node: references)');

  for (const name of [
    'CODING_WINDOWS', 'FACTOR_KEYS', 'factorStats', 'convertStep1Value',
    'autoMapHeaderless', 'inspectTabularText', 'buildConfigsFromTable',
    'parseConfigCsv', 'validateDesignRows'
  ]) {
    assert.ok(name in browserAnalysis, `doe/browser-analysis.js should re-export ${name}`);
  }
});

test('convertStep1Value round-trips Actual -> Coded -> Actual without NaN across all windows', () => {
  for (const [winKey, win] of Object.entries(CODING_WINDOWS)) {
    for (const f of win.factors) {
      const { centre, halfRange } = factorStats(f);
      for (const sample of [f.low, centre, f.high, centre + 1.6818 * halfRange]) {
        const coded = convertStep1Value(sample, f, 'actual', 'coded');
        assert.ok(Number.isFinite(coded), `${winKey}.${f.letter} coded should be finite`);
        const back = convertStep1Value(coded, f, 'coded', 'actual', { clampActual: false });
        assert.ok(Number.isFinite(back), `${winKey}.${f.letter} actual round-trip should be finite`);
        assert.ok(Math.abs(back - sample) < 1e-9, `${winKey}.${f.letter}: ${back} !== ${sample}`);
      }
    }
  }
  assert.equal(convertStep1Value(NaN, CODING_WINDOWS.screening.factors[0], 'actual', 'coded'), null);
});

test('validateDesignRows enforces strict Actual/Coded limits, dud advisory, and subset scale mismatch', () => {
  const screening = CODING_WINDOWS.screening.factors.map(f => ({ ...f, included: true }));

  // Actual out-of-range + missing/non-numeric hard block.
  const actualRes = validateDesignRows([
    { pullBackAngle: 215, stopAngle: 100, bungeePosition: 3, armHole: 3, pinElevation: 2 },
    { pullBackAngle: 160, stopAngle: 'bad', bungeePosition: '', armHole: 3, pinElevation: 2 }
  ], { mode: 'actual', codingLevels: screening, bounds: FACTOR_BOUNDS });
  assert.equal(actualRes.valid, false);
  assert.equal(actualRes.outOfRangeCells.length, 1);
  assert.equal(actualRes.errors.length, 3);
  assert.equal(actualRes.errors[0].side, 'high');

  // Coded CCD axial alpha = 1.682 on Screening overshoots A (160 + 1.682*30 = 210.46 > 200).
  const codedCcd = validateDesignRows([
    { pullBackAngle: 1.682, stopAngle: 0, bungeePosition: 0, armHole: 0, pinElevation: 0 },
    { pullBackAngle: -1.682, stopAngle: 0, bungeePosition: 0, armHole: 0, pinElevation: 0 }
  ], { mode: 'coded', codingLevels: screening, bounds: FACTOR_BOUNDS });
  assert.equal(codedCcd.valid, false);
  assert.equal(codedCcd.outOfRangeCells.length, 1);
  assert.equal(codedCcd.outOfRangeCells[0].key, 'pullBackAngle');
  assert.equal(codedCcd.scaleMismatch, null, 'CCD -alpha must not trigger a false Coded->Actual warning');

  // Advisory dud corner: valid=true, warns without hard-blocking.
  const dudRes = validateDesignRows([
    { pullBackAngle: 95, stopAngle: 110, bungeePosition: 3, armHole: 3, pinElevation: 2 }
  ], { mode: 'actual', codingLevels: screening, bounds: FACTOR_BOUNDS });
  assert.equal(dudRes.valid, true);
  assert.equal(dudRes.duds.length, 1);
  assert.equal(dudRes.duds[0].effectiveStop, effectiveStopAngle(110, 2));

  // Generalized scale mismatch on active [C, D, E] subset only.
  const cdeOnly = screening.map(f => ({
    ...f,
    included: ['bungeePosition', 'armHole', 'pinElevation'].includes(f.key)
  }));
  const codedInActual = validateDesignRows([
    { pullBackAngle: 160, stopAngle: 102.5, bungeePosition: -1, armHole: 0, pinElevation: 1 }
  ], { mode: 'actual', codingLevels: cdeOnly, bounds: FACTOR_BOUNDS });
  assert.equal(codedInActual.scaleMismatch?.suggested, 'coded');

  const actualInCoded = validateDesignRows([
    { pullBackAngle: 160, stopAngle: 102.5, bungeePosition: 2, armHole: 3, pinElevation: 4 }
  ], { mode: 'coded', codingLevels: cdeOnly, bounds: FACTOR_BOUNDS });
  assert.equal(actualInCoded.scaleMismatch?.suggested, 'actual');
});

test('inspectTabularText keeps mixed headerless rows and autoMapHeaderless validates column counts', () => {
  const mixed = inspectTabularText('180, 105, abc, 3, 2\n160, 100, 3, 3, 2');
  assert.equal(mixed.hasHeader, false);
  assert.equal(mixed.dataRows.length, 2);
  assert.deepEqual(mixed.dataRowIndices, [0, 1]);
  assert.equal(mixed.rawRows.length, 2);

  const active3 = ['pullBackAngle', 'stopAngle', 'bungeePosition'];
  const matchActive = autoMapHeaderless(3, active3, FACTOR_KEYS);
  assert.equal(matchActive.status, 'active-match');
  assert.equal(matchActive.mismatch, false);
  assert.deepEqual(matchActive.mapping, active3);

  const matchAll = autoMapHeaderless(5, active3, FACTOR_KEYS);
  assert.equal(matchAll.status, 'all-match');
  assert.equal(matchAll.mismatch, false);
  assert.deepEqual(matchAll.mapping, FACTOR_KEYS);

  const mismatch = autoMapHeaderless(4, active3, FACTOR_KEYS);
  assert.equal(mismatch.status, 'mismatch');
  assert.equal(mismatch.mismatch, true);
  assert.deepEqual(mismatch.expectedCounts, [3, 5]);
});

test('buildConfigsFromTable respects unmappedDefaults before coded centre and reports strict violations', () => {
  const coded3 = inspectTabularText('A,B,C\n-1,-1,-1\n1,1,1\n2.5,0,0');
  const strict = buildConfigsFromTable(coded3, {
    mapping: coded3.mapping,
    hasHeader: true,
    scale: 'coded',
    codingFactors: CODING_WINDOWS.screening.factors,
    unmappedDefaults: { armHole: 1.5, pinElevation: 4.0 },
    clampOutOfRange: false
  });
  assert.equal(strict.clamped, 0);
  assert.equal(strict.rows[0].armHole, 1.5, 'unmappedDefaults must override coded window centre');
  assert.equal(strict.rows[0].pinElevation, 4.0);
  assert.equal(strict.rows[2].pullBackAngle, 235, 'unclamped out-of-range value preserved in strict mode');
  assert.equal(strict.violations.length, 1);
  assert.equal(strict.violations[0].kind, 'out-of-range');
  assert.deepEqual(strict.sourceRowIndices, [1, 2, 3]);

  // Partially corrupt row must record violation and store NaN in strict mode.
  const corruptMulti = inspectTabularText('180, 105, abc, 3, 2\n160, 100, 3, 3, 2');
  const strictMulti = buildConfigsFromTable(corruptMulti, {
    mapping: corruptMulti.mapping,
    hasHeader: false,
    scale: 'actual',
    clampOutOfRange: false
  });
  assert.equal(strictMulti.violations.length, 1);
  assert.equal(strictMulti.violations[0].kind, 'non-numeric');
  assert.ok(Number.isNaN(strictMulti.rows[0].bungeePosition));

  // Single-row headerless paste uses autoMapHeaderless in the UI mapper.
  const corruptSingle = inspectTabularText('180, 105, abc, 3, 2');
  const strictSingle = buildConfigsFromTable(corruptSingle, {
    mapping: autoMapHeaderless(corruptSingle.colCount, FACTOR_KEYS, FACTOR_KEYS).mapping,
    hasHeader: false,
    scale: 'actual',
    clampOutOfRange: false
  });
  assert.equal(strictSingle.violations.length, 1);
  assert.equal(strictSingle.violations[0].kind, 'non-numeric');
  assert.ok(Number.isNaN(strictSingle.rows[0].bungeePosition));
});

test('centralComposite, augmentWithCcd, and alpha feasibility cover k=2..5, CCD-Ready, and quadratic fitting', () => {
  assert.equal(centralComposite(2, { alpha: 'face', centrePoints: 3 }).length, 11);
  assert.equal(centralComposite(3, { alpha: 'face', centrePoints: 3 }).length, 17);
  assert.equal(centralComposite(4, { alpha: 'face', centrePoints: 3 }).length, 27);
  assert.equal(centralComposite(5, { alpha: 'face', centrePoints: 3, halfFraction: true }).length, 29);
  assert.ok(Math.abs(rotatableAlpha(3) - 8 ** 0.25) < 1e-12);
  assert.equal(rotatableAlpha(5, { halfFraction: true }), 2);

  // Blocked CCD metadata
  const blk = centralComposite(3, { alpha: 'face', blocked: true, centreCube: 2, centreAxial: 2 });
  assert.equal(blk.rows.length, 18);
  assert.equal(blk.blocks.filter(b => b === 1).length, 10);
  assert.equal(blk.blocks.filter(b => b === 2).length, 8);

  // augmentWithCcd appends axial + centre and rejects inscribed
  const cube3 = centralComposite(3, { alpha: 'face', centreCube: 0, centreAxial: 0 }).slice(0, 8);
  const aug = augmentWithCcd(cube3, { alpha: 'face', centreAxial: 2 });
  assert.equal(aug.length, 8);
  assert.throws(() => augmentWithCcd(cube3, { alpha: 'inscribed' }), /Inscribed/);

  // Screening k=3 rotatable overshoots A (210.46 > 200); maxFeasibleAlpha is 4/3 = 1.333 floored.
  const screen3 = CODING_WINDOWS.screening.factors.slice(0, 3);
  const screenFeas = checkAlphaFeasibility(screen3, rotatableAlpha(3), FACTOR_BOUNDS);
  assert.equal(screenFeas.feasible, false);
  assert.ok(screenFeas.overshoots.some(o => o.key === 'pullBackAngle' && o.overHigh));
  assert.equal(maxFeasibleAlpha(screen3, FACTOR_BOUNDS), 1.333);

  // CCD-Ready window fits rotatable alpha for k=2, 3, 4, and k=5 half-fraction.
  for (const k of [2, 3, 4, 5]) {
    const f = CODING_WINDOWS.ccdReady.factors.slice(0, k);
    const feas = checkAlphaFeasibility(f, rotatableAlpha(k, { halfFraction: k === 5 }), FACTOR_BOUNDS);
    assert.equal(feas.feasible, true, `ccdReady should fit rotatable CCD for k=${k}`);
  }

  // Quadratic fit works cleanly on CCF, CCC (ccdReady), and CCI for k=3.
  const ccdFactors = CODING_WINDOWS.ccdReady.factors.slice(0, 3);
  for (const alpha of ['face', 'rotatable', 'inscribed']) {
    const rows = centralComposite(3, { alpha, centrePoints: 3 });
    const rng = makeRng(5005);
    const shots = [];
    rows.forEach((coded, idx) => {
      const config = {
        id: idx + 1,
        armHole: 3,
        pinElevation: 3
      };
      ccdFactors.forEach((f, j) => {
        const { centre, halfRange } = factorStats(f);
        config[f.key] = centre + coded[j] * halfRange;
      });
      const sim = simulateShot(config, rng, 1);
      shots.push({ config, distance: sim.distance, sigma: 0.1 });
    });
    const res = browserAnalysis.analyzeCollectedShots(shots, { order: 'quadratic', response: 'mean' });
    assert.equal(res.ok, true, `quadratic fit should succeed for CCD ${alpha}`);
    assert.equal(res.order, 'quadratic');
    assert.ok(res.rSquared > 0.99, `expected R² > 0.99 for CCD ${alpha}, got ${res.rSquared}`);
  }
});

test('inspectTabularText handles mixed headerless rows, single-row headers, delimiters, CRLF/BOM, and quotes', () => {
  for (const text of [
    '180,105,a,3,2\n160,100,3,3,2',
    '180,105,a,3,2',
    '180,105,y,3,2\n160,100,3,3,2',
    '180,105,run,3,2\n160,100,3,3,2'
  ]) {
    const res = inspectTabularText(text);
    assert.equal(res.hasHeader, false, `mixed numeric row should not be treated as header: ${text}`);
    assert.equal(res.dataRows.length, text.includes('\n') ? 2 : 1);
  }

  const singleHdr = inspectTabularText('A,B,C');
  assert.equal(singleHdr.hasHeader, true);
  assert.equal(singleHdr.dataRows.length, 0);

  const quoted = inspectTabularText('\uFEFF"Pull, Angle";"Stop";"Bungee"\r\n\r\n180;105;3,\r\n');
  assert.equal(quoted.delimiter, ';');
  assert.equal(quoted.hasHeader, true);
  assert.equal(quoted.headers[0], 'Pull, Angle');
  assert.equal(quoted.dataRows.length, 1);

  const tsv = inspectTabularText('A\tB\tC\r\n-1\t1\t0\r\n1\t-1\t0');
  assert.equal(tsv.delimiter, '\t');
  assert.equal(tsv.suggestedScale, 'coded');
  assert.equal(tsv.dataRows.length, 2);
});

test('validateDesignRows catches degenerate windows, booleans, Infinity, and exact coded boundary values', () => {
  const degen = [{ letter: 'A', name: 'Pull-back', key: 'pullBackAngle', low: 160, high: 160, unit: '°', included: true }];
  const dRes = validateDesignRows([{ pullBackAngle: 999 }], { mode: 'coded', codingLevels: degen, bounds: FACTOR_BOUNDS });
  assert.equal(dRes.valid, false);
  assert.equal(dRes.errors[0].kind, 'invalid-window');

  const ccdA = [CODING_WINDOWS.ccdReady.factors[0]].map(f => ({ ...f, included: true }));
  const badTypes = validateDesignRows(
    [{ pullBackAngle: true }, { pullBackAngle: Infinity }, { pullBackAngle: '180abc' }],
    { mode: 'actual', codingLevels: ccdA, bounds: FACTOR_BOUNDS }
  );
  assert.equal(badTypes.valid, false);
  assert.equal(badTypes.errors.length, 3);

  // Exact unrounded coded value (40/15) decodes cleanly to 200 without false OOB.
  const exactRes = validateDesignRows([{ pullBackAngle: String(40 / 15) }], {
    mode: 'coded', codingLevels: ccdA, bounds: FACTOR_BOUNDS
  });
  assert.equal(exactRes.valid, true);
  assert.equal(exactRes.outOfRangeCells.length, 0);
});

test('buildConfigsFromTable default clampOutOfRange=true, duds, and unmappedDefaults=0', () => {
  const text = inspectTabularText('A,B,C\n250,115,3\n95,115,3');
  const built = buildConfigsFromTable(text, {
    mapping: text.mapping,
    hasHeader: true,
    scale: 'actual',
    unmappedDefaults: { armHole: 0, pinElevation: 2 }
  });
  assert.equal(built.clamped, 2); // A=250 clamped to 200 AND armHole=0 clamped to 1
  assert.equal(built.rows[0].pullBackAngle, 200);
  assert.equal(built.rows[0].armHole, 1); // unmappedDefaults 0 respected (not silently replaced by default 3)
  assert.equal(built.duds.length, 1);
  assert.equal(built.duds[0].rowIndex, 1);
});

test('CCD and alpha feasibility edge cases: augmentWithCcd rejects inscribed/ragged/invalid rows', () => {
  // Full 2^5 CCD (halfFraction: false) = 32 + 10 + 3 = 45
  assert.equal(centralComposite(5, { alpha: 'face', centrePoints: 3, halfFraction: false }).length, 45);
  // Custom numeric alpha
  const custom = centralComposite(2, { alpha: 1.25, centrePoints: 0 });
  assert.ok(custom.some(r => r[0] === 1.25 && r[1] === 0));

  for (const badAlpha of [0, -1, NaN, Infinity]) {
    assert.throws(() => centralComposite(3, { alpha: badAlpha }));
    assert.throws(() => checkAlphaFeasibility(CODING_WINDOWS.screening.factors.slice(0, 3), badAlpha, FACTOR_BOUNDS));
  }
  for (const badK of [1, 6, 2.5]) {
    assert.throws(() => centralComposite(badK));
  }
  assert.equal(maxFeasibleAlpha([], FACTOR_BOUNDS), 0);
  assert.equal(maxFeasibleAlpha([{ key: 'pullBackAngle', low: 160, high: 160 }], FACTOR_BOUNDS), 0);

  // augmentWithCcd rejects inscribed cubes, ragged rows, single-row, non-finite, and k < 2.
  const cciCube = centralComposite(3, { alpha: 'inscribed', centrePoints: 0 }).slice(0, 8);
  assert.throws(() => augmentWithCcd(cciCube, { alpha: 'rotatable', centreAxial: 2 }), /unit-cube/);
  assert.throws(() => augmentWithCcd([[-1, -1], [1]], { alpha: 'face' }), /Ragged/);
  assert.throws(() => augmentWithCcd([[-1, -1]], { alpha: 'face' }), /at least 2 unit-cube/);
  assert.throws(() => augmentWithCcd([[-1], [1]], { alpha: 'face' }), /<2-factor/);
  assert.throws(() => augmentWithCcd([[-1, NaN], [1, 1]], { alpha: 'face' }), /Non-numeric/);
});
