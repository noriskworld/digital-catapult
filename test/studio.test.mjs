import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { calculateLaunch } from '../physics.js';
import { CatapultStudio } from '../studio.js';

const origDoc = globalThis.document;
const origWin = globalThis.window;
const origGetComputedStyle = globalThis.getComputedStyle;
const origRAF = globalThis.requestAnimationFrame;
const origCAF = globalThis.cancelAnimationFrame;

function installMockDom({ reducedMotion = false } = {}) {
  const listeners = new Map();
  let nextRafId = 1;
  const rafQueue = new Map();

  const ctxStub = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
        return () => ({ addColorStop() {} });
      }
      if (prop === 'measureText') {
        return text => ({ width: String(text ?? '').length * 6 });
      }
      return () => {};
    },
    set() { return true; }
  });

  const canvasStub = {
    width: 1040,
    height: 410,
    style: {},
    getAttribute: name => (name === 'width' ? '1040' : name === 'height' ? '410' : null),
    getBoundingClientRect: () => ({ width: 1040, height: 410, left: 0, top: 0 }),
    getContext: () => ctxStub,
    addEventListener: (type, fn) => listeners.set(type, fn),
    setPointerCapture: () => {}
  };

  globalThis.document = {
    documentElement: { dataset: { theme: 'dark' } },
    getElementById: id => (id === 'studio-canvas' ? canvasStub : null)
  };
  globalThis.window = {
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: reducedMotion })
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.requestAnimationFrame = cb => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    rafQueue.delete(id);
  };

  return { canvasStub, listeners, rafQueue };
}

after(() => {
  globalThis.document = origDoc;
  globalThis.window = origWin;
  globalThis.getComputedStyle = origGetComputedStyle;
  globalThis.requestAnimationFrame = origRAF;
  globalThis.cancelAnimationFrame = origCAF;
});

function makeLevels() {
  return [
    { letter: 'A', key: 'pullBackAngle', name: 'Pull-back', unit: '°', low: 130, high: 190 },
    { letter: 'B', key: 'stopAngle', name: 'Stop', unit: '°', low: 95, high: 110 },
    { letter: 'C', key: 'bungeePosition', name: 'Bungee', unit: '', low: 2, high: 4 },
    { letter: 'D', key: 'armHole', name: 'Arm Hole', unit: '', low: 2, high: 4 },
    { letter: 'E', key: 'pinElevation', name: 'Pin Elev', unit: '', low: 1.5, high: 3 }
  ];
}

function makeShot(id, pull = 170, stop = 105, bungee = 3, arm = 3, pin = 2.25, dist = null) {
  const config = { id: String(id), pullBackAngle: pull, stopAngle: stop, bungeePosition: bungee, armHole: arm, pinElevation: pin };
  const launch = calculateLaunch(pull, stop, bungee, arm, pin);
  return { config, launch, distance: dist ?? launch.distance, color: '#38bdf8' };
}

test('setHighlighted("all") cleanly exits both mid-flight and settled Batch View', () => {
  installMockDom({ reducedMotion: false });
  const batchEvents = [];
  let completed = 0;
  const studio = new CatapultStudio('studio-canvas', {
    getCodingLevels: makeLevels,
    onBatchStateChange: active => batchEvents.push(active)
  });

  // Mid-flight interruption
  studio.animateBatch([makeShot(1), makeShot(2, 160)], {
    targetM: 10,
    totalShots: 2,
    configCount: 2,
    onComplete: () => { completed++; }
  });
  assert.equal(studio.hasBatch(), true);
  assert.deepEqual(batchEvents, [true]);

  studio.setHighlighted('all', { animate: false });
  assert.equal(studio.hasBatch(), false);
  assert.equal(studio.activeAnimKind, null);
  assert.equal(completed, 1);
  assert.deepEqual(batchEvents, [true, false]);

  // Settled Batch View interruption
  studio.showBatch([makeShot(1), makeShot(2, 160)], { targetM: 10, totalShots: 2, configCount: 2 });
  assert.equal(studio.hasBatch(), true);
  studio.setHighlighted('all', { animate: false });
  assert.equal(studio.hasBatch(), false);
  assert.equal(studio.getBatchSummary(), null);
  assert.deepEqual(batchEvents, [true, false, true, false]);
});

test('cancelAnimations stops Demo Tour by default and preserves it when keepTour is true', () => {
  installMockDom({ reducedMotion: false });
  const tourEvents = [];
  const studio = new CatapultStudio('studio-canvas', {
    getCodingLevels: makeLevels,
    onTourStateChange: running => tourEvents.push(running)
  });

  studio.toggleTour();
  assert.equal(studio.tourActive, true);
  assert.deepEqual(tourEvents, [true]);

  studio.cancelAnimations({ keepTour: true });
  assert.equal(studio.tourActive, true);
  assert.deepEqual(tourEvents, [true]);

  studio.cancelAnimations();
  assert.equal(studio.tourActive, false);
  assert.deepEqual(tourEvents, [true, false]);
});

test('showBatch and animateBatch preserve full-batch summary stats and fire onComplete once under reduced motion', () => {
  installMockDom({ reducedMotion: true });
  let completed = 0;
  const studio = new CatapultStudio('studio-canvas', {
    getCodingLevels: makeLevels
  });

  const shown = [makeShot(1, 160, 105, 3, 3, 2.25, 8.0)];
  const summary = { meanDist: 10.25, minDist: 0, maxDist: 18.4, dudCount: 1 };

  studio.showBatch(shown, { targetM: 12, totalShots: 20, configCount: 2, summary });
  const s1 = studio.getBatchSummary();
  assert.equal(s1.allCount, 20);
  assert.equal(s1.shownCount, 1);
  assert.equal(s1.meanDist, 10.25);
  assert.equal(s1.minDist, 0);
  assert.equal(s1.maxDist, 18.4);
  assert.equal(s1.dudCount, 1);
  assert.equal(s1.targetM, 12);

  studio.animateBatch(shown, {
    targetM: 12,
    totalShots: 20,
    configCount: 2,
    summary,
    onComplete: () => { completed++; }
  });
  assert.equal(completed, 1);
  studio.clearBatch();
  assert.equal(completed, 1);
  assert.equal(studio.hasBatch(), false);
  assert.equal(studio.getBatchSummary(), null);
});

test('setTarget snaps displayMaxRangeM immediately so distant targets render on first draw', () => {
  installMockDom({ reducedMotion: false });
  const studio = new CatapultStudio('studio-canvas', { getCodingLevels: makeLevels });

  studio.setTarget(25);
  assert.ok(studio.displayMaxRangeM >= 26.5, `expected >= 26.5, got ${studio.displayMaxRangeM}`);
  studio.clearBatch();
});

test('syncToCodingWindow({ resetToCentre: true }) exits settled Batch View and stops an active tour', () => {
  installMockDom({ reducedMotion: false });
  const batchEvents = [];
  const tourEvents = [];
  const studio = new CatapultStudio('studio-canvas', {
    getCodingLevels: makeLevels,
    onBatchStateChange: active => batchEvents.push(active),
    onTourStateChange: running => tourEvents.push(running)
  });

  studio.showBatch([makeShot(1)], { targetM: 10, totalShots: 1, configCount: 1 });
  assert.equal(studio.hasBatch(), true);
  studio.syncToCodingWindow({ resetToCentre: true });
  assert.equal(studio.hasBatch(), false);
  assert.deepEqual(batchEvents, [true, false]);

  studio.toggleTour();
  assert.equal(studio.tourActive, true);
  studio.syncToCodingWindow({ resetToCentre: true });
  assert.equal(studio.tourActive, false);
  assert.deepEqual(tourEvents, [true, false]);
});

test('clicking canvas in Batch View clears batch without overwriting pullBackAngle', () => {
  const { listeners } = installMockDom({ reducedMotion: false });
  const studio = new CatapultStudio('studio-canvas', { getCodingLevels: makeLevels });
  studio.setSettings({ pullBackAngle: 175, stopAngle: 100 });
  const beforePull = studio.getSettings().pullBackAngle;

  studio.showBatch([makeShot(1, 150, 95, 2, 2, 1)], { targetM: 10, totalShots: 1, configCount: 1 });
  assert.equal(studio.hasBatch(), true);

  let prevented = false;
  listeners.get('pointerdown')?.({ button: 0, clientX: 200, clientY: 200, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(studio.hasBatch(), false);
  assert.equal(studio.getSettings().pullBackAngle, beforePull);
});
