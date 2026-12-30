/**
 * Full-width, high-DPI, 2.5D interactive and animated Catapult Studio.
 *
 * Pure Canvas 2D procedural rendering backed directly by constants.js and
 * physics.js (zero external libraries, zero assets, zero URLs, zero storage).
 */

import {
  ARM_LENGTH,
  BAND_ANCHOR,
  BAND_ATTACH_RATIO,
  BAND_REST_LENGTH,
  FACTOR_BOUNDS,
  DEFAULT_NOISE_SCALE,
  springRate,
  effectiveStopAngle,
  clamp
} from './constants.js';
import {
  calculateLaunch,
  simulateShot,
  predictSigma,
  trajectoryAt,
  apexHeight,
  makeRng
} from './physics.js';

const DEG = Math.PI / 180;
const TOUR_ORDER = ['A', 'B', 'C', 'D', 'E', 'Y'];
const BURST_COLORS = ['#ef4444', '#38bdf8', '#10b981', '#f59e0b', '#a855f7'];
const FACTOR_META = {
  A: { key: 'pullBackAngle', label: 'A · Pull-back', unit: '°' },
  B: { key: 'stopAngle', label: 'B · Stop Angle', unit: '°' },
  C: { key: 'bungeePosition', label: 'C · Bungee', unit: '' },
  D: { key: 'armHole', label: 'D · Arm Hole', unit: '' },
  E: { key: 'pinElevation', label: 'E · Pin Elev', unit: '' }
};
const HANDLE_PRIORITY = ['E', 'D', 'B', 'C', 'A'];

const easeInOutCubic = t => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);
const easeInCubic = t => t * t * t;

function bandLenMeters(angleDeg) {
  const rad = angleDeg * DEG;
  const attach = ARM_LENGTH * BAND_ATTACH_RATIO;
  return Math.hypot(attach * Math.cos(rad) - BAND_ANCHOR.x, attach * Math.sin(rad) - BAND_ANCHOR.y);
}

function storedEnergyJ(settings) {
  const effStop = effectiveStopAngle(settings.stopAngle, settings.pinElevation);
  if (settings.pullBackAngle <= effStop) return 0;
  const extPull = Math.max(0, bandLenMeters(settings.pullBackAngle) - BAND_REST_LENGTH);
  const extStop = Math.max(0, bandLenMeters(effStop) - BAND_REST_LENGTH);
  return Math.max(0, 0.5 * springRate(settings.bungeePosition) * (extPull ** 2 - extStop ** 2));
}

const MAX_ENERGY_J = storedEnergyJ({
  pullBackAngle: FACTOR_BOUNDS.pullBackAngle.max,
  stopAngle: FACTOR_BOUNDS.stopAngle.min,
  bungeePosition: FACTOR_BOUNDS.bungeePosition.max,
  armHole: FACTOR_BOUNDS.armHole.min,
  pinElevation: FACTOR_BOUNDS.pinElevation.min
});

function snapToStep(val, bounds) {
  const snapped = Math.round(val / bounds.step) * bounds.step;
  return clamp(Math.round(snapped * 1000) / 1000, bounds.min, bounds.max);
}

function fmtNum(val, dec = 2) {
  if (!Number.isFinite(val)) return '—';
  const f = 10 ** dec;
  const r = Math.round(val * f) / f;
  return String(Object.is(r, -0) ? 0 : r);
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

export class CatapultStudio {
  /**
   * @param {string} canvasId
   * @param {object} callbacks
   */
  constructor(canvasId, {
    getCodingLevels,
    getNoiseScale,
    onHighlightChange,
    onSettingsChange,
    onTourStateChange,
    onBatchStateChange
  } = {}) {
    this.canvas = document.getElementById(canvasId);
    this.ctx = this.canvas?.getContext('2d') ?? null;
    this.getCodingLevels = getCodingLevels ?? (() => []);
    this.getNoiseScale = getNoiseScale ?? (() => DEFAULT_NOISE_SCALE);
    this.onHighlightChange = onHighlightChange ?? (() => {});
    this.onSettingsChange = onSettingsChange ?? (() => {});
    this.onTourStateChange = onTourStateChange ?? (() => {});
    this.onBatchStateChange = onBatchStateChange ?? (() => {});

    this.defaultWidth = Number(this.canvas?.getAttribute('width')) || 1040;
    this.defaultHeight = Number(this.canvas?.getAttribute('height')) || 410;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;

    this.settings = this.#centreFromLevels();
    this.armAngleDeg = this.settings.pullBackAngle;
    this.highlighted = 'all';
    this.hovered = null;
    this.dragging = null;

    this.displayMaxRangeM = 14;
    this.rafId = null;
    this.activeAnimKind = null;
    this.tourActive = false;
    this.tourIndex = -1;
    this.tourTimer = null;

    // Transient animation & shot visualization state.
    this.bandVibration = 0;
    this.bandPhase = 0;
    this.stopImpactFlash = 0;
    this.ballInCup = true;
    this.activeFlight = null; // { launch, rangeScale, distance, color, trail, posX, posY, bouncing, ... }
    this.lastShot = null;     // { distance, nominal, launch, rangeScale, stochastic }
    this.burstShots = [];     // array of { distance, launch, rangeScale, color }
    this.burstSummary = null; // { count, mean, sd }
    this.burstRngSeed = 7001;
    this.pulsePhase = 0;
    this.sweepRestore = null;
    this.slowMo = false;
    this.shotPhase = null;
    this.armTrailAngles = [];
    this.releaseCue = null;
    this.ghostReleaseAngle = null;
    this.impactRipple = 0;
    this.comparisonShots = [];
    this.comparisonBadge = null;
    this.welcomeTimer = null;

    // Unified Step 2 DOE batch execution overlay & optional target marker.
    this.targetM = null;
    this.batchState = null;
    this.batchWatchdog = null;
    this.batchCancelCb = null;

    if (this.canvas) {
      this.#bindPointerEvents();
      this.syncBackingStore();
    }
    this.#notifySettings('init');
  }

  #reducedMotion() {
    return typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  }

  #centreFromLevels() {
    const levels = this.getCodingLevels();
    const s = {};
    for (const key of Object.keys(FACTOR_BOUNDS)) {
      const f = levels.find(item => item.key === key);
      const b = FACTOR_BOUNDS[key];
      if (f && f.included === false && Number.isFinite(f.holdValue)) {
        s[key] = clamp(f.holdValue, b.min, b.max);
      } else {
        s[key] = f ? clamp((f.low + f.high) / 2, b.min, b.max) : b.default;
      }
    }
    return s;
  }

  #palette() {
    const styles = getComputedStyle(document.documentElement);
    const read = (name, fallback) => styles.getPropertyValue(name).trim() || fallback;
    const isLight = document.documentElement.dataset.theme === 'light'
      || document.documentElement.dataset.theme === 'schneider';
    return {
      isLight,
      skyTop: read('--canvas-sky-top', '#0b1329'),
      skyBottom: read('--canvas-sky-bottom', '#0f172a'),
      groundTop: read('--canvas-ground-top', '#1e293b'),
      groundBottom: read('--canvas-ground-bottom', '#0f172a'),
      horizon: read('--canvas-horizon', '#38bdf8'),
      gridLine: isLight ? 'rgba(15, 23, 42, 0.05)' : 'rgba(148, 163, 184, 0.06)',
      shadow: isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(0, 0, 0, 0.36)',
      textPrimary: read('--text-primary', '#f8fafc'),
      textSecondary: read('--text-secondary', '#94a3b8'),
      accent: read('--accent-color', '#3b82f6'),
      accentStrong: read('--accent-strong', '#38bdf8'),
      accentSoft: read('--accent-soft-bg', 'rgba(56, 189, 248, 0.12)'),
      success: read('--success-color', '#10b981'),
      successText: read('--success-text', '#6ee7b7'),
      successBg: read('--success-bg', 'rgba(16, 185, 129, 0.14)'),
      warning: read('--warning-color', '#f59e0b'),
      warningText: read('--warning-text', '#fcd34d'),
      warningBg: read('--warning-bg', 'rgba(245, 158, 11, 0.14)'),
      danger: read('--danger-color', '#ef4444'),
      dangerText: read('--danger-btn-text', '#f87171'),
      dangerBg: read('--danger-bg', 'rgba(239, 68, 68, 0.14)'),
      surface: read('--surface-color', '#1e293b'),
      border: read('--border-color', '#334155'),
      woodLight: read('--diag-wood-light', '#e2bc6b'),
      woodMid: read('--diag-wood-mid', '#c6963d'),
      woodDark: read('--diag-wood-dark', '#8e6722'),
      woodStroke: read('--diag-wood-stroke', '#f6dc9b'),
      cheekFill: read('--diag-cheek-fill', '#243044'),
      cheekBack: isLight ? '#d8c593' : '#182235',
      cheekStroke: read('--diag-cheek-stroke', '#c6963d'),
      protractorInk: read('--diag-protractor-ink', '#cbd5e1'),
      metalLight: read('--diag-metal-light', '#e2e8f0'),
      metalDark: read('--diag-metal-dark', '#64748b'),
      metalStroke: read('--diag-metal-stroke', '#cbd5e1'),
      bandStroke: read('--diag-band-stroke', '#fb923c'),
      bandDark: read('--diag-band-dark', '#c2410c'),
      ballLight: read('--diag-ball-light', '#f8fafc'),
      ballMid: read('--diag-ball-mid', '#93c5fd'),
      ballStroke: read('--diag-ball-stroke', '#38bdf8'),
      tapeFill: read('--diag-tape-fill', '#eab308'),
      tapeStroke: read('--diag-tape-stroke', '#a16207'),
      tapeInk: read('--diag-tape-ink', '#0f172a'),
      badgeBg: read('--diag-badge-bg', 'rgba(15, 23, 42, 0.9)'),
      badgeBorder: read('--diag-badge-border', 'rgba(148, 163, 184, 0.35)'),
      housingFill: read('--accent-color', '#2563eb'),
      cupStroke: read('--canvas-cup-stroke', '#d97706')
    };
  }

  #computeLayout() {
    const W = this.width;
    const H = this.height;
    const groundY = H - 74;
    const armPx = clamp(Math.min(W * 0.165, (groundY - 56) * 0.62), 92, 168);
    const cx = Math.round(Math.max(armPx + 42, W * 0.22));
    const cy = groundY - 22;
    const rCheek = armPx * 0.56;
    const rStop = armPx * 0.67;
    const rPullArc = armPx * 0.85;
    const rPin = armPx * 0.46;

    const towerX = Math.round(cx + armPx * 0.40);
    const towerW = Math.round(clamp(armPx * 0.145, 16, 24));
    const towerTop = Math.round(cy - armPx * 0.72);
    const towerBottom = cy + 6;
    const towerCenterX = towerX + towerW / 2;
    const slotTop = towerTop + 14;
    const slotBottom = towerBottom - 16;

    const tapeEndX = W - 24;
    const pxPerM = (tapeEndX - cx) / Math.max(4, this.displayMaxRangeM);

    const pt = (r, deg) => {
      const rad = deg * DEG;
      return [cx + r * Math.cos(rad), cy - r * Math.sin(rad)];
    };
    const anchorYAt = pos => {
      const t = clamp((pos - 1) / 4, 0, 1);
      return slotBottom - t * (slotBottom - slotTop);
    };
    const holeR = h => (0.5 + h * 0.1) * armPx;
    const xFromMeters = m => cx + m * pxPerM;

    return {
      W, H, groundY, armPx, cx, cy,
      rCheek, rStop, rPullArc, rPin,
      towerX, towerW, towerTop, towerBottom, towerCenterX, slotTop, slotBottom,
      tapeEndX, pxPerM, ballR: clamp(armPx * 0.052, 6, 8.5),
      pt, anchorYAt, holeR, xFromMeters
    };
  }

  #getHandles(L = this.#computeLayout()) {
    const s = this.settings;
    const effStop = effectiveStopAngle(s.stopAngle, s.pinElevation);
    const [aX, aY] = L.pt(L.armPx + 4, this.armAngleDeg);
    const [bX, bY] = L.pt(L.rStop, s.stopAngle);
    const cX = L.towerCenterX;
    const cY = L.anchorYAt(s.bungeePosition);
    const [dX, dY] = L.pt(L.holeR(s.armHole), this.armAngleDeg);
    const [eX, eY] = L.pt(L.rPin, effStop);
    return {
      A: { x: aX, y: aY, r: 22 },
      B: { x: bX, y: bY, r: 20 },
      C: { x: cX, y: cY, r: 20 },
      D: { x: dX, y: dY, r: 20 },
      E: { x: eX, y: eY, r: 20 }
    };
  }

  #desiredMaxRangeM() {
    const nom = calculateLaunch(
      this.settings.pullBackAngle, this.settings.stopAngle,
      this.settings.bungeePosition, this.settings.armHole, this.settings.pinElevation
    );
    const sigma = predictSigma(this.settings, this.getNoiseScale());
    let maxM = nom.valid ? nom.distance + 2.5 * sigma : 8;
    if (this.lastShot?.distance) maxM = Math.max(maxM, this.lastShot.distance + 1.5);
    for (const b of this.burstShots) maxM = Math.max(maxM, b.distance + 1.5);
    for (const c of this.comparisonShots) {
      if (c.distance) maxM = Math.max(maxM, c.distance + 1.5);
    }
    if (this.activeFlight?.distance) maxM = Math.max(maxM, this.activeFlight.distance + 1.5);
    if (this.targetM !== null) maxM = Math.max(maxM, this.targetM + 1.5);
    if (this.batchState?.scaleMaxDist ?? this.batchState?.maxDist) {
      maxM = Math.max(maxM, (this.batchState.scaleMaxDist ?? this.batchState.maxDist) + 1.5);
    }
    return Math.max(12, Math.ceil((maxM + 1.5) / 2) * 2);
  }

  #snapScale() {
    this.displayMaxRangeM = this.#desiredMaxRangeM();
  }

  #stepScaleSmooth() {
    const target = this.#desiredMaxRangeM();
    this.displayMaxRangeM += (target - this.displayMaxRangeM) * 0.22;
    if (Math.abs(target - this.displayMaxRangeM) < 0.05) this.displayMaxRangeM = target;
  }

  /** Computes pixel coordinates along a physics trajectory anchored at release cup -> tape landing. */
  #projectTrajectory(L, launch, targetDistance, samples = 48, armHoleOverride = null) {
    const effStop = launch.effectiveStopAngle || effectiveStopAngle(this.settings.stopAngle, this.settings.pinElevation);
    const cupR = L.holeR(armHoleOverride ?? this.settings.armHole);
    const [relSX, relSY] = L.pt(cupR, effStop);
    const landSX = L.xFromMeters(targetDistance);
    const landSY = L.groundY - L.ballR;

    const rawApex = apexHeight(launch);
    const relY = launch.releaseY;
    const spanX = Math.max(1e-6, launch.distance - launch.releaseX);
    let maxAboveChord = 0.05;
    const rawPts = [];
    for (let i = 0; i <= samples; i++) {
      const t = (i / samples) * launch.flightTime;
      const p = trajectoryAt(launch, t, 1);
      const u = clamp((p.x - launch.releaseX) / spanX, 0, 1);
      const chordY = relY * (1 - u);
      const above = Math.max(0, p.y - chordY);
      if (above > maxAboveChord) maxAboveChord = above;
      rawPts.push({ u, above });
    }
    const maxAllowedPeakPx = Math.max(70, Math.min(relSY - 54, L.groundY - 96));
    const desiredPeakPx = clamp(maxAllowedPeakPx * clamp(rawApex / 5.5, 0.42, 1.0), 58, maxAllowedPeakPx);

    const pts = rawPts.map(({ u, above }) => {
      const baseX = relSX + u * (landSX - relSX);
      const baseY = relSY + u * (landSY - relSY);
      const lift = (above / maxAboveChord) * desiredPeakPx;
      return { x: baseX, y: Math.max(36, baseY - lift), u };
    });

    const atProgress = frac => {
      const clamped = clamp(frac, 0, 1);
      const idxF = clamped * samples;
      const i0 = Math.floor(idxF);
      const i1 = Math.min(samples, i0 + 1);
      const f = idxF - i0;
      const a = pts[i0];
      const b = pts[i1];
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    };

    return { pts, relSX, relSY, landSX, landSY, atProgress };
  }

  #notifySettings(source = 'external') {
    const launch = calculateLaunch(
      this.settings.pullBackAngle, this.settings.stopAngle,
      this.settings.bungeePosition, this.settings.armHole, this.settings.pinElevation
    );
    const sigma = predictSigma(this.settings, this.getNoiseScale());
    const energy = storedEnergyJ(this.settings);
    this.onSettingsChange(this.getSettings(), {
      launch,
      sigma,
      energy,
      noiseScale: this.getNoiseScale(),
      source,
      lastShot: this.lastShot,
      burstSummary: this.burstSummary
    });
  }

  /* ------------------------------------------------------------- public API */

  syncBackingStore() {
    if (!this.canvas || !this.ctx) return;
    const rect = this.canvas.getBoundingClientRect();
    let w;
    let h;
    if (rect.width <= 0 || rect.height <= 0) {
      if (this.width > 0 && this.height > 0) return;
      w = this.defaultWidth;
      h = this.defaultHeight;
    } else {
      w = Math.round(rect.width);
      h = Math.round(rect.height);
    }
    const ratio = window.devicePixelRatio || 1;
    this.width = w;
    this.height = h;
    this.dpr = ratio;
    this.canvas.width = Math.round(w * ratio);
    this.canvas.height = Math.round(h * ratio);
    this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.draw();
  }

  getSettings() {
    return { ...this.settings };
  }

  setSettings(next, { keepBurst = false, source = 'external', snapScale = false } = {}) {
    if (!next) return;
    if (source === 'drag' || source === 'grid') {
      if (this.welcomeTimer !== null) {
        clearTimeout(this.welcomeTimer);
        this.welcomeTimer = null;
      }
      this.comparisonShots = [];
      this.comparisonBadge = null;
      this.shotPhase = null;
    }
    for (const key of Object.keys(FACTOR_BOUNDS)) {
      if (Number.isFinite(next[key])) {
        const b = FACTOR_BOUNDS[key];
        this.settings[key] = clamp(next[key], b.min, b.max);
      }
    }
    if (!this.activeFlight && this.activeAnimKind !== 'fire') {
      this.armAngleDeg = this.settings.pullBackAngle;
    }
    if (!keepBurst) {
      this.burstShots = [];
      this.burstSummary = null;
      if (source === 'drag' || source === 'external') this.lastShot = null;
    }
    if (snapScale || (source !== 'drag' && !this.activeAnimKind)) this.#snapScale();
    else this.#stepScaleSmooth();
    this.#notifySettings(source);
    this.draw();
  }

  setSlowMo(enabled) {
    this.slowMo = Boolean(enabled);
    return this.slowMo;
  }

  scheduleWelcomeShot(delayMs = 480) {
    if (this.welcomeTimer !== null) clearTimeout(this.welcomeTimer);
    if (this.#reducedMotion()) return;
    this.welcomeTimer = setTimeout(() => {
      this.welcomeTimer = null;
      if (!this.canvas || this.canvas.getBoundingClientRect().width <= 0) return;
      if (!this.dragging && !this.activeAnimKind && !this.tourActive) {
        this.fireTestShot({ stochastic: true });
      }
    }, delayMs);
  }

  syncToCodingWindow({ resetToCentre = false } = {}) {
    if (resetToCentre) {
      if (this.batchState) this.clearBatch({ redraw: false });
      this.cancelAnimations();
      this.settings = this.#centreFromLevels();
      this.armAngleDeg = this.settings.pullBackAngle;
      this.ballInCup = true;
      this.activeFlight = null;
      this.lastShot = null;
      this.burstShots = [];
      this.burstSummary = null;
      this.comparisonShots = [];
      this.comparisonBadge = null;
      this.shotPhase = null;
      this.#snapScale();
      this.#notifySettings('window');
    } else {
      this.#stepScaleSmooth();
      this.#notifySettings('levels');
    }
    this.draw();
  }

  setTarget(targetM) {
    this.targetM = Number.isFinite(targetM) && targetM > 0 ? targetM : null;
    this.#snapScale();
    this.draw();
  }

  hasBatch() {
    return Boolean(this.batchState);
  }

  getBatchSummary() {
    const b = this.batchState;
    if (!b) return null;
    return {
      configCount: b.configCount,
      allCount: b.allCount,
      shownCount: b.shots.length,
      meanDist: b.meanDist,
      minDist: b.minDist,
      maxDist: b.maxDist,
      dudCount: b.dudCount,
      targetM: this.targetM
    };
  }

  clearBatch({ redraw = true } = {}) {
    const hadBatch = Boolean(this.batchState);
    if (this.batchWatchdog !== null) {
      clearTimeout(this.batchWatchdog);
      this.batchWatchdog = null;
    }
    if (this.activeAnimKind === 'batch' && this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
      this.activeAnimKind = null;
    }
    if (this.batchCancelCb) {
      const cb = this.batchCancelCb;
      this.batchCancelCb = null;
      cb();
    }
    this.batchState = null;
    this.armAngleDeg = this.settings.pullBackAngle;
    this.ballInCup = true;
    this.armTrailAngles = [];
    this.bandVibration = 0;
    this.stopImpactFlash = 0;
    this.shotPhase = null;
    if (hadBatch) this.onBatchStateChange(false);
    if (redraw) {
      this.#snapScale();
      this.draw();
    }
  }

  #buildBatchState(live, { targetM, totalShots, configCount, summary, phase, simTime }) {
    const dists = live.map(s => s.distance);
    const meanDist = Number.isFinite(summary?.meanDist)
      ? summary.meanDist
      : dists.reduce((a, b) => a + b, 0) / dists.length;
    const minDist = Number.isFinite(summary?.minDist) ? summary.minDist : Math.min(...dists);
    const maxDist = Number.isFinite(summary?.maxDist) ? summary.maxDist : Math.max(...dists);
    const scaleMaxDist = Math.max(maxDist, ...dists);
    const dudCount = Number.isFinite(summary?.dudCount)
      ? summary.dudCount
      : Math.max(0, totalShots - live.length);
    const baseStopAngle = live.reduce((sum, s) => sum + (s.config?.stopAngle ?? 105), 0) / live.length;
    const stopAngle = live.reduce((sum, s) => sum + s.launch.effectiveStopAngle, 0) / live.length;
    const bungeePosition = live.reduce((sum, s) => sum + (s.config?.bungeePosition ?? 3), 0) / live.length;
    const armHole = live[0]?.config?.armHole ?? 3;
    const maxFlightTime = Math.max(0.05, ...live.map(s => s.launch.flightTime));
    const startAngle = Math.max(...live.map(s => s.config?.pullBackAngle ?? this.settings.pullBackAngle));
    return {
      shots: live,
      allCount: totalShots,
      configCount,
      meanDist,
      minDist,
      maxDist,
      scaleMaxDist,
      dudCount,
      startAngle,
      baseStopAngle,
      stopAngle,
      bungeePosition,
      armHole,
      phase,
      simTime: simTime ?? maxFlightTime,
      maxFlightTime
    };
  }

  showBatch(shots, { targetM = this.targetM, totalShots = shots.length, configCount = shots.length, summary = null } = {}) {
    this.stopTour();
    this.cancelAnimations();
    this.targetM = Number.isFinite(targetM) && targetM > 0 ? targetM : null;
    const live = (shots ?? []).filter(s => s && s.distance > 0 && s.launch?.valid);
    if (live.length === 0) {
      this.clearBatch({ redraw: true });
      return;
    }
    this.lastShot = null;
    this.burstShots = [];
    this.burstSummary = null;
    this.comparisonShots = [];
    this.comparisonBadge = null;
    this.batchState = this.#buildBatchState(live, {
      targetM: this.targetM,
      totalShots,
      configCount,
      summary,
      phase: 'settled'
    });
    this.armAngleDeg = this.batchState.stopAngle;
    this.ballInCup = false;
    this.armTrailAngles = [];
    this.#snapScale();
    this.onBatchStateChange(true);
    this.draw();
  }

  animateBatch(shots, {
    targetM = this.targetM,
    totalShots = shots.length,
    configCount = shots.length,
    summary = null,
    onComplete = null
  } = {}) {
    this.stopTour();
    this.cancelAnimations();
    this.targetM = Number.isFinite(targetM) && targetM > 0 ? targetM : null;
    const live = (shots ?? []).filter(s => s && s.distance > 0 && s.launch?.valid);
    if (live.length === 0) {
      this.clearBatch({ redraw: true });
      onComplete?.();
      return;
    }

    this.lastShot = null;
    this.burstShots = [];
    this.burstSummary = null;
    this.comparisonShots = [];
    this.comparisonBadge = null;
    this.batchState = this.#buildBatchState(live, {
      targetM: this.targetM,
      totalShots,
      configCount,
      summary,
      phase: 'swing',
      simTime: 0
    });
    const { startAngle, stopAngle, maxFlightTime } = this.batchState;
    this.#snapScale();
    this.onBatchStateChange(true);

    if (this.#reducedMotion()) {
      this.batchState.phase = 'settled';
      this.batchState.simTime = maxFlightTime;
      this.armAngleDeg = stopAngle;
      this.ballInCup = false;
      this.draw();
      onComplete?.();
      return;
    }

    const speedMul = this.slowMo ? 2.0 : 1.0;
    const swingMs = 420 * speedMul;
    const flightMs = clamp(maxFlightTime * 950, 750, 1500) * speedMul;
    this.activeAnimKind = 'batch';
    this.ballInCup = true;
    this.armAngleDeg = startAngle;
    this.armTrailAngles = [];

    let finished = false;
    let t0 = null;

    const cleanup = () => {
      if (this.batchWatchdog !== null) {
        clearTimeout(this.batchWatchdog);
        this.batchWatchdog = null;
      }
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this.batchCancelCb = null;
      this.activeAnimKind = null;
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      if (this.batchState) {
        this.batchState.phase = 'settled';
        this.batchState.simTime = maxFlightTime;
      }
      this.armAngleDeg = stopAngle;
      this.ballInCup = false;
      this.armTrailAngles = [];
      this.stopImpactFlash = 0;
      this.bandVibration = 0;
      this.draw();
      onComplete?.();
    };

    const cancel = () => {
      if (finished) return;
      finished = true;
      cleanup();
      onComplete?.();
    };

    this.batchCancelCb = cancel;
    this.batchWatchdog = setTimeout(finish, swingMs + flightMs + 1500);

    const frame = ts => {
      if (finished || !this.batchState) return;
      if (t0 === null) t0 = ts;
      const elapsed = ts - t0;

      if (elapsed < swingMs) {
        const u = clamp(elapsed / swingMs, 0, 1);
        const eased = easeInCubic(u);
        this.armAngleDeg = startAngle + (stopAngle - startAngle) * eased;
        this.armTrailAngles.push(this.armAngleDeg);
        if (this.armTrailAngles.length > 7) this.armTrailAngles.shift();
        this.batchState.phase = 'swing';
        this.ballInCup = true;
        this.draw();
        this.rafId = requestAnimationFrame(frame);
        return;
      }

      if (this.batchState.phase === 'swing') {
        this.batchState.phase = 'flight';
        this.armAngleDeg = stopAngle;
        this.ballInCup = false;
        this.stopImpactFlash = 1;
        this.bandVibration = 1;
      }

      const fElapsed = elapsed - swingMs;
      const frac = clamp(fElapsed / flightMs, 0, 1);
      this.batchState.simTime = frac * maxFlightTime;
      this.stopImpactFlash = Math.max(0, this.stopImpactFlash - 0.08);
      this.bandVibration = Math.max(0, this.bandVibration - 0.04);
      this.bandPhase += 0.65;
      if (frac > 0.25) this.armTrailAngles = [];
      this.draw();

      if (frac >= 1) {
        finish();
      } else {
        this.rafId = requestAnimationFrame(frame);
      }
    };

    this.rafId = requestAnimationFrame(frame);
  }

  setHighlighted(id, { animate = false } = {}) {
    const valid = ['all', 'A', 'B', 'C', 'D', 'E', 'Y'];
    const next = valid.includes(id) ? id : 'all';
    const hadBatch = Boolean(this.batchState);
    if (hadBatch) this.clearBatch({ redraw: false });
    if (this.tourActive && !animate) this.stopTour();
    if (next === 'all') {
      this.stopTour();
      this.cancelAnimations();
      this.comparisonShots = [];
      this.comparisonBadge = null;
      this.shotPhase = null;
    }
    this.highlighted = next;
    this.onHighlightChange(next);
    if (animate && next !== 'all') {
      if (next === 'Y') this.runYBurst(5);
      else this.animateFactor(next);
      return;
    }
    if (hadBatch) this.#snapScale();
    this.draw();
  }

  cancelAnimations({ keepTour = false } = {}) {
    if (!keepTour) this.stopTour();
    if (this.welcomeTimer !== null) {
      clearTimeout(this.welcomeTimer);
      this.welcomeTimer = null;
    }
    if (this.batchWatchdog !== null) {
      clearTimeout(this.batchWatchdog);
      this.batchWatchdog = null;
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (!keepTour && this.tourTimer !== null) {
      clearTimeout(this.tourTimer);
      this.tourTimer = null;
    }
    if (this.batchCancelCb) {
      const cb = this.batchCancelCb;
      this.batchCancelCb = null;
      cb();
    }
    if (this.batchState && this.batchState.phase !== 'settled') {
      this.batchState = null;
      this.onBatchStateChange(false);
    }
    const wasSweep = this.activeAnimKind === 'sweep';
    if (wasSweep && this.sweepRestore) {
      this.settings = { ...this.sweepRestore };
      this.#notifySettings('restore');
    }
    this.sweepRestore = null;
    this.activeAnimKind = null;
    this.activeFlight = null;
    this.ballInCup = true;
    this.bandVibration = 0;
    this.stopImpactFlash = 0;
    this.shotPhase = null;
    this.armTrailAngles = [];
    this.releaseCue = null;
    this.ghostReleaseAngle = null;
    this.impactRipple = 0;
    this.armAngleDeg = this.settings.pullBackAngle;
  }

  stopTour() {
    if (!this.tourActive) return;
    this.tourActive = false;
    this.tourIndex = -1;
    if (this.tourTimer !== null) {
      clearTimeout(this.tourTimer);
      this.tourTimer = null;
    }
    this.onTourStateChange(false);
  }

  toggleTour() {
    if (this.welcomeTimer !== null) {
      clearTimeout(this.welcomeTimer);
      this.welcomeTimer = null;
    }
    if (this.batchState) this.clearBatch({ redraw: false });
    if (this.tourActive) {
      this.stopTour();
      this.cancelAnimations();
      this.comparisonShots = [];
      this.comparisonBadge = null;
      this.highlighted = 'all';
      this.onHighlightChange('all');
      this.draw();
      return;
    }
    this.cancelAnimations();
    this.burstShots = [];
    this.burstSummary = null;
    this.comparisonShots = [];
    this.comparisonBadge = null;
    this.lastShot = null;
    this.tourActive = true;
    this.tourIndex = -1;
    this.onTourStateChange(true);
    this.#advanceTour();
  }

  #advanceTour() {
    if (!this.tourActive) return;
    this.tourIndex++;
    if (this.tourIndex >= TOUR_ORDER.length) {
      this.tourActive = false;
      this.tourIndex = -1;
      this.highlighted = 'all';
      this.onHighlightChange('all');
      this.onTourStateChange(false);
      this.draw();
      return;
    }
    const id = TOUR_ORDER[this.tourIndex];
    this.highlighted = id;
    this.onHighlightChange(id);
    if (id === 'Y') {
      this.runYBurst(5, () => {
        if (!this.tourActive) return;
        this.tourTimer = setTimeout(() => this.#advanceTour(), 900);
      }, { keepTour: true });
    } else {
      this.animateFactor(id, () => {
        if (!this.tourActive) return;
        this.tourTimer = setTimeout(() => this.#advanceTour(), 650);
      }, { keepTour: true });
    }
  }

  /** Animates real Low (-1) vs. High (+1) comparison launches for one factor across its DOE window. */
  animateFactor(letter, onDone = null, { keepTour = false } = {}) {
    if (!keepTour) this.stopTour();
    if (this.batchState) this.clearBatch({ redraw: false });
    const meta = FACTOR_META[letter];
    if (!meta) return;
    const f = this.getCodingLevels().find(item => item.letter === letter);
    const b = FACTOR_BOUNDS[meta.key];
    const low = f ? f.low : b.min;
    const high = f ? f.high : b.max;
    const centre = clamp((low + high) / 2, b.min, b.max);

    this.cancelAnimations({ keepTour });
    this.burstShots = [];
    this.burstSummary = null;
    this.comparisonShots = [];
    this.comparisonBadge = null;
    this.lastShot = null;
    this.highlighted = letter;
    this.onHighlightChange(letter);

    const baseSettings = { ...this.#centreFromLevels() };
    const lowSettings = { ...baseSettings, [meta.key]: clamp(low, b.min, b.max) };
    const highSettings = { ...baseSettings, [meta.key]: clamp(high, b.min, b.max) };
    const nomLow = calculateLaunch(
      lowSettings.pullBackAngle, lowSettings.stopAngle,
      lowSettings.bungeePosition, lowSettings.armHole, lowSettings.pinElevation
    );
    const nomHigh = calculateLaunch(
      highSettings.pullBackAngle, highSettings.stopAngle,
      highSettings.bungeePosition, highSettings.armHole, highSettings.pinElevation
    );
    const effLow = effectiveStopAngle(lowSettings.stopAngle, lowSettings.pinElevation);
    const effHigh = effectiveStopAngle(highSettings.stopAngle, highSettings.pinElevation);

    const lowColor = '#38bdf8';
    const highColor = '#f59e0b';
    const makeShotEntry = (tag, settingsObj, nom, color) => ({
      tag,
      label: `${tag} (${fmtNum(settingsObj[meta.key], 2)}${meta.unit})`,
      distance: nom.valid ? nom.distance : 0,
      launch: nom,
      rangeScale: 1,
      armHole: settingsObj.armHole,
      dud: !nom.valid,
      color,
      strokeDash: tag === '−1' ? [6, 4] : []
    });
    const lowEntry = makeShotEntry('−1', lowSettings, nomLow, lowColor);
    const highEntry = makeShotEntry('+1', highSettings, nomHigh, highColor);
    const badge = {
      factor: meta.label,
      lowLabel: `${fmtNum(low, 2)}${meta.unit}`,
      highLabel: `${fmtNum(high, 2)}${meta.unit}`,
      dLow: nomLow.valid ? nomLow.distance : null,
      dHigh: nomHigh.valid ? nomHigh.distance : null,
      deltaY: nomLow.valid && nomHigh.valid ? nomHigh.distance - nomLow.distance : null
    };

    if (this.#reducedMotion()) {
      this.comparisonShots = [lowEntry, highEntry];
      this.comparisonBadge = badge;
      this.settings = { ...baseSettings };
      this.armAngleDeg = this.settings.pullBackAngle;
      this.#snapScale();
      this.#notifySettings('animate');
      this.draw();
      onDone?.();
      return;
    }

    const speedMul = this.slowMo ? 1.85 : 1.0;
    const tAEnd = 420 * speedMul;
    const tBSwing = tAEnd + 320 * speedMul;
    const tBEnd = tBSwing + 740 * speedMul;
    const tCEnd = tBEnd + 500 * speedMul;
    const tDSwing = tCEnd + 320 * speedMul;
    const tDEnd = tDSwing + 740 * speedMul;
    const tTotal = tDEnd + 360 * speedMul;

    this.activeAnimKind = 'sweep';
    this.sweepRestore = { ...baseSettings };
    const startTs = performance.now();
    this.displayMaxRangeM = Math.max(
      12,
      Math.ceil((Math.max(lowEntry.distance, highEntry.distance, 8) + 3) / 2) * 2
    );

    let hitLow = false;
    let hitHigh = false;
    let savedLow = false;
    let savedHigh = false;

    const pushTrail = angle => {
      this.armTrailAngles.push(angle);
      if (this.armTrailAngles.length > 7) this.armTrailAngles.shift();
    };

    const frame = now => {
      if (this.activeAnimKind !== 'sweep') return;
      const elapsed = now - startTs;
      this.pulsePhase = now * 0.008;
      this.#stepScaleSmooth();

      if (elapsed < tAEnd) {
        const u = easeInOutCubic(elapsed / tAEnd);
        this.settings = { ...baseSettings, [meta.key]: clamp(centre + (low - centre) * u, b.min, b.max) };
        this.armAngleDeg = this.settings.pullBackAngle;
        this.ballInCup = true;
        this.activeFlight = null;
        this.ghostReleaseAngle = null;
        this.releaseCue = null;
        this.armTrailAngles = [];
        this.shotPhase = 'load';
      } else if (elapsed < tBSwing) {
        const u = easeInCubic((elapsed - tAEnd) / (tBSwing - tAEnd));
        this.settings = { ...lowSettings };
        this.armAngleDeg = lowSettings.pullBackAngle + (effLow - lowSettings.pullBackAngle) * u;
        pushTrail(this.armAngleDeg);
        this.ballInCup = true;
        this.shotPhase = 'swing';
      } else if (elapsed < tBEnd) {
        const post = elapsed - tBSwing;
        const fDur = tBEnd - tBSwing;
        if (!hitLow) {
          hitLow = true;
          this.ballInCup = false;
          this.stopImpactFlash = nomLow.valid ? 0.9 : 0;
          this.bandVibration = nomLow.valid ? 0.9 : 0;
          this.ghostReleaseAngle = effLow;
          this.armTrailAngles = [];
          if (nomLow.valid) {
            this.releaseCue = {
              armHole: lowSettings.armHole,
              effStop: effLow,
              launchAngleDeg: nomLow.launchAngleDeg,
              releaseVelocity: nomLow.releaseVelocity,
              alpha: 1
            };
          }
        }
        const frac = clamp(post / fDur, 0, 1);
        this.armAngleDeg = effLow + Math.exp(-post / 90) * Math.sin(post * 0.06) * 2.8;
        this.bandVibration = Math.exp(-post / 180) * 0.9;
        this.bandPhase = post * 0.095;
        this.stopImpactFlash = Math.max(0, 1 - post / 230);
        if (this.releaseCue) this.releaseCue.alpha = Math.max(0, 1 - frac * 1.45);
        this.shotPhase = frac < 0.2 ? 'release' : 'flight';
        this.activeFlight = nomLow.valid ? {
          ...lowEntry,
          progress: frac,
          landed: frac >= 0.98,
          bounceOffset: 0,
          bounceXOffset: 0
        } : null;
      } else if (elapsed < tCEnd) {
        if (!savedLow) {
          savedLow = true;
          this.comparisonShots = [lowEntry];
          this.activeFlight = null;
          this.releaseCue = null;
          this.ghostReleaseAngle = null;
          this.impactRipple = 1;
        }
        const u = easeInOutCubic((elapsed - tBEnd) / (tCEnd - tBEnd));
        this.settings = { ...baseSettings, [meta.key]: clamp(low + (high - low) * u, b.min, b.max) };
        this.armAngleDeg = this.settings.pullBackAngle;
        this.ballInCup = true;
        this.bandVibration = 0;
        this.stopImpactFlash = 0;
        this.impactRipple = Math.max(0, 1 - u * 2.2);
        this.shotPhase = 'load';
      } else if (elapsed < tDSwing) {
        const u = easeInCubic((elapsed - tCEnd) / (tDSwing - tCEnd));
        this.settings = { ...highSettings };
        this.armAngleDeg = highSettings.pullBackAngle + (effHigh - highSettings.pullBackAngle) * u;
        pushTrail(this.armAngleDeg);
        this.ballInCup = true;
        this.impactRipple = 0;
        this.shotPhase = 'swing';
      } else if (elapsed < tDEnd) {
        const post = elapsed - tDSwing;
        const fDur = tDEnd - tDSwing;
        if (!hitHigh) {
          hitHigh = true;
          this.ballInCup = false;
          this.stopImpactFlash = nomHigh.valid ? 1 : 0;
          this.bandVibration = nomHigh.valid ? 1 : 0;
          this.ghostReleaseAngle = effHigh;
          this.armTrailAngles = [];
          if (nomHigh.valid) {
            this.releaseCue = {
              armHole: highSettings.armHole,
              effStop: effHigh,
              launchAngleDeg: nomHigh.launchAngleDeg,
              releaseVelocity: nomHigh.releaseVelocity,
              alpha: 1
            };
          }
        }
        const frac = clamp(post / fDur, 0, 1);
        this.armAngleDeg = effHigh + Math.exp(-post / 90) * Math.sin(post * 0.06) * 3.2;
        this.bandVibration = Math.exp(-post / 180);
        this.bandPhase = post * 0.095;
        this.stopImpactFlash = Math.max(0, 1 - post / 230);
        if (this.releaseCue) this.releaseCue.alpha = Math.max(0, 1 - frac * 1.45);
        this.shotPhase = frac < 0.2 ? 'release' : 'flight';
        this.activeFlight = nomHigh.valid ? {
          ...highEntry,
          progress: frac,
          landed: frac >= 0.98,
          bounceOffset: 0,
          bounceXOffset: 0
        } : null;
      } else {
        if (!savedHigh) {
          savedHigh = true;
          this.comparisonShots = [lowEntry, highEntry];
          this.comparisonBadge = badge;
          this.activeFlight = null;
          this.releaseCue = null;
          this.ghostReleaseAngle = null;
          this.impactRipple = 1;
        }
        const u = clamp((elapsed - tDEnd) / (tTotal - tDEnd), 0, 1);
        this.settings = { ...baseSettings, [meta.key]: clamp(high + (centre - high) * easeInOutCubic(u), b.min, b.max) };
        this.armAngleDeg = this.settings.pullBackAngle;
        this.ballInCup = true;
        this.bandVibration = 0;
        this.stopImpactFlash = 0;
        this.impactRipple = Math.max(0, 1 - u * 1.5);
        this.shotPhase = 'land';
      }

      this.#notifySettings('animate');
      this.draw();

      if (elapsed < tTotal) {
        this.rafId = requestAnimationFrame(frame);
      } else {
        this.rafId = null;
        this.activeAnimKind = null;
        this.sweepRestore = null;
        this.activeFlight = null;
        this.armTrailAngles = [];
        this.releaseCue = null;
        this.ghostReleaseAngle = null;
        this.impactRipple = 0;
        this.settings = { ...baseSettings };
        this.armAngleDeg = this.settings.pullBackAngle;
        this.comparisonShots = [lowEntry, highEntry];
        this.comparisonBadge = badge;
        this.shotPhase = 'land';
        this.#notifySettings('animate');
        this.draw();
        onDone?.();
      }
    };
    this.rafId = requestAnimationFrame(frame);
  }

  /** Fires one physical shot with a 5-stage launch sequence: load -> swing -> release -> strobe flight -> bounce & loupe. */
  fireTestShot({ stochastic = true, onDone = null, keepTour = false, keepComparison = false } = {}) {
    if (!keepTour) this.stopTour();
    if (this.batchState) this.clearBatch({ redraw: false });
    this.cancelAnimations();
    this.burstShots = [];
    this.burstSummary = null;
    if (!keepComparison) {
      this.comparisonShots = [];
      this.comparisonBadge = null;
    }

    const shot = stochastic
      ? simulateShot(this.settings, Math.random, this.getNoiseScale())
      : (() => {
          const nom = calculateLaunch(
            this.settings.pullBackAngle, this.settings.stopAngle,
            this.settings.bungeePosition, this.settings.armHole, this.settings.pinElevation
          );
          return { distance: nom.distance, launch: nom, nominal: nom };
        })();

    const effStop = effectiveStopAngle(this.settings.stopAngle, this.settings.pinElevation);
    if (!shot.launch.valid) {
      this.lastShot = {
        distance: 0,
        launch: shot.launch,
        nominal: shot.nominal,
        rangeScale: 1,
        armHole: this.settings.armHole,
        stochastic,
        dud: true
      };
      this.shotPhase = null;
      this.#notifySettings('fire');
      this.draw();
      onDone?.();
      return;
    }

    const launch = shot.launch;
    const rangeScale = launch.distance > launch.releaseX
      ? (shot.distance - launch.releaseX) / (launch.distance - launch.releaseX)
      : 1;
    const armHoleAtFire = this.settings.armHole;
    if (this.#reducedMotion()) {
      this.lastShot = {
        distance: shot.distance,
        launch,
        nominal: shot.nominal,
        rangeScale,
        armHole: armHoleAtFire,
        stochastic
      };
      this.shotPhase = 'land';
      this.#snapScale();
      this.#notifySettings('fire');
      this.draw();
      onDone?.();
      return;
    }

    this.activeAnimKind = 'fire';
    this.ballInCup = true;
    this.lastShot = null;
    this.armTrailAngles = [];
    this.releaseCue = null;
    this.ghostReleaseAngle = null;
    this.impactRipple = 0;

    const startAngle = this.settings.pullBackAngle;
    const cockStart = Math.max(effStop + 12, startAngle - 24);
    const speedMul = this.slowMo ? 2.1 : 1.0;
    const loadMs = 320 * speedMul;
    const swingMs = 440 * speedMul;
    const releaseMs = 150 * speedMul;
    const flightMs = clamp(launch.flightTime * 950, 880, 1480) * speedMul;
    const bounceMs = 540 * speedMul;
    const returnMs = 380 * speedMul;
    const tSwingEnd = loadMs + swingMs;
    const tFlightEnd = tSwingEnd + flightMs;
    const tBounceEnd = tFlightEnd + bounceMs;
    const totalMs = tBounceEnd + returnMs;

    const startTs = performance.now();
    this.activeFlight = {
      launch,
      rangeScale,
      distance: shot.distance,
      armHole: armHoleAtFire,
      color: this.#palette().success,
      progress: 0,
      landed: false,
      bounceOffset: 0,
      bounceXOffset: 0
    };
    this.#snapScale();

    let hitStop = false;
    let touchedGround = false;
    const frame = now => {
      if (this.activeAnimKind !== 'fire') return;
      const elapsed = now - startTs;
      this.#stepScaleSmooth();

      if (elapsed < loadMs) {
        const u = easeInOutCubic(elapsed / loadMs);
        this.armAngleDeg = cockStart + (startAngle - cockStart) * u;
        this.ballInCup = true;
        this.shotPhase = 'load';
      } else if (elapsed < tSwingEnd) {
        const t = easeInCubic((elapsed - loadMs) / swingMs);
        this.armAngleDeg = startAngle + (effStop - startAngle) * t;
        this.armTrailAngles.push(this.armAngleDeg);
        if (this.armTrailAngles.length > 7) this.armTrailAngles.shift();
        this.ballInCup = true;
        this.shotPhase = 'swing';
      } else {
        if (!hitStop) {
          hitStop = true;
          this.ballInCup = false;
          this.stopImpactFlash = 1;
          this.bandVibration = 1;
          this.ghostReleaseAngle = effStop;
          this.armTrailAngles = [];
          this.releaseCue = {
            armHole: armHoleAtFire,
            effStop,
            launchAngleDeg: launch.launchAngleDeg,
            releaseVelocity: launch.releaseVelocity,
            alpha: 1
          };
        }
        const post = elapsed - tSwingEnd;
        const recoil = Math.exp(-post / (105 * speedMul)) * Math.sin(post * 0.055 / speedMul) * 3.8;
        this.bandVibration = Math.exp(-post / (220 * speedMul));
        this.bandPhase = (post * 0.095) / speedMul;
        this.stopImpactFlash = Math.max(0, 1 - post / (290 * speedMul));

        if (elapsed < tFlightEnd) {
          this.armAngleDeg = effStop + Math.max(-1.5, recoil);
          const prog = clamp(post / flightMs, 0, 1);
          this.activeFlight.progress = prog;
          this.activeFlight.landed = false;
          this.activeFlight.bounceOffset = 0;
          this.activeFlight.bounceXOffset = 0;
          if (this.releaseCue) {
            this.releaseCue.alpha = post < releaseMs ? 1 : Math.max(0, 1 - (post - releaseMs) / (flightMs * 0.52));
          }
          this.shotPhase = post < releaseMs ? 'release' : 'flight';
        } else if (elapsed < tBounceEnd) {
          if (!touchedGround) {
            touchedGround = true;
            this.impactRipple = 1;
          }
          const bt = (elapsed - tFlightEnd) / bounceMs;
          this.armAngleDeg = effStop;
          this.activeFlight.progress = 1;
          this.activeFlight.landed = true;
          this.impactRipple = Math.max(0, 1 - bt * 1.45);
          this.releaseCue = null;
          this.shotPhase = 'land';
          if (bt < 0.62) {
            const b1 = bt / 0.62;
            this.activeFlight.bounceOffset = Math.sin(b1 * Math.PI) * 18;
            this.activeFlight.bounceXOffset = (1 - b1) * -6;
          } else {
            const b2 = (bt - 0.62) / 0.38;
            this.activeFlight.bounceOffset = Math.sin(b2 * Math.PI) * 6;
            this.activeFlight.bounceXOffset = 0;
          }
        } else {
          const rt = clamp((elapsed - tBounceEnd) / returnMs, 0, 1);
          this.armAngleDeg = effStop + (startAngle - effStop) * easeInOutCubic(rt);
          this.activeFlight.progress = 1;
          this.activeFlight.landed = true;
          this.activeFlight.bounceOffset = 0;
          this.activeFlight.bounceXOffset = 0;
          this.impactRipple = 0;
          this.ghostReleaseAngle = null;
          this.releaseCue = null;
          this.shotPhase = 'land';
          this.lastShot = {
            distance: shot.distance,
            launch,
            nominal: shot.nominal,
            rangeScale,
            armHole: armHoleAtFire,
            stochastic
          };
        }
      }

      this.draw();

      if (elapsed < totalMs) {
        this.rafId = requestAnimationFrame(frame);
      } else {
        this.rafId = null;
        this.activeAnimKind = null;
        this.activeFlight = null;
        this.ballInCup = true;
        this.bandVibration = 0;
        this.stopImpactFlash = 0;
        this.impactRipple = 0;
        this.ghostReleaseAngle = null;
        this.releaseCue = null;
        this.armTrailAngles = [];
        this.armAngleDeg = this.settings.pullBackAngle;
        this.shotPhase = 'land';
        this.lastShot = {
          distance: shot.distance,
          launch,
          nominal: shot.nominal,
          rangeScale,
          armHole: armHoleAtFire,
          stochastic
        };
        this.#notifySettings('fire');
        this.draw();
        onDone?.();
      }
    };
    this.rafId = requestAnimationFrame(frame);
  }

  /** Fires a rapid stochastic burst (default 5 shots) to make σ scatter tangible on the measuring tape. */
  runYBurst(count = 5, onDone = null, { keepTour = false } = {}) {
    if (!keepTour) this.stopTour();
    if (this.batchState) this.clearBatch({ redraw: false });
    this.cancelAnimations({ keepTour });
    this.highlighted = 'Y';
    this.onHighlightChange('Y');
    this.burstShots = [];
    this.burstSummary = null;
    this.lastShot = null;

    const rng = makeRng((this.burstRngSeed += 131));
    const planned = [];
    for (let i = 0; i < count; i++) {
      const shot = simulateShot(this.settings, rng, this.getNoiseScale());
      if (!shot.launch.valid || !(shot.distance > 0)) continue;
      const launch = shot.launch;
      planned.push({
        distance: shot.distance,
        launch,
        nominal: shot.nominal,
        rangeScale: launch.distance > launch.releaseX
          ? (shot.distance - launch.releaseX) / (launch.distance - launch.releaseX)
          : 1,
        color: BURST_COLORS[i % BURST_COLORS.length]
      });
    }
    if (planned.length === 0) {
      this.#notifySettings('burst');
      this.draw();
      onDone?.();
      return;
    }

    const computeSummary = list => {
      const mean = list.reduce((a, b) => a + b.distance, 0) / list.length;
      const variance = list.length > 1
        ? list.reduce((a, b) => a + (b.distance - mean) ** 2, 0) / (list.length - 1)
        : 0;
      return { count: list.length, mean, sd: Math.sqrt(variance) };
    };

    if (this.#reducedMotion()) {
      this.burstShots = planned;
      this.burstSummary = computeSummary(planned);
      this.#snapScale();
      this.#notifySettings('burst');
      this.draw();
      onDone?.();
      return;
    }

    this.activeAnimKind = 'burst';
    const effStop = effectiveStopAngle(this.settings.stopAngle, this.settings.pinElevation);
    const startAngle = this.settings.pullBackAngle;
    const perShotMs = 340 * (this.slowMo ? 2.0 : 1.0);
    const startTs = performance.now();
    this.#snapScale();

    const frame = now => {
      if (this.activeAnimKind !== 'burst') return;
      const elapsed = now - startTs;
      const idx = Math.floor(elapsed / perShotMs);
      const localT = (elapsed % perShotMs) / perShotMs;
      this.#stepScaleSmooth();

      while (this.burstShots.length < Math.min(idx, planned.length)) {
        this.burstShots.push(planned[this.burstShots.length]);
      }

      if (idx < planned.length) {
        const cur = planned[idx];
        const swingFrac = 0.24;
        if (localT < swingFrac) {
          this.armAngleDeg = startAngle + (effStop - startAngle) * easeInCubic(localT / swingFrac);
          this.ballInCup = true;
          this.activeFlight = null;
        } else {
          const ft = (localT - swingFrac) / (1 - swingFrac);
          this.armAngleDeg = effStop + Math.exp(-ft * 6) * Math.sin(ft * 18) * 2.5;
          this.bandVibration = Math.exp(-ft * 5) * 0.85;
          this.bandPhase = ft * 24;
          this.stopImpactFlash = Math.max(0, 1 - ft * 3.5);
          this.ballInCup = false;
          this.activeFlight = {
            ...cur,
            progress: clamp(ft, 0, 1),
            landed: ft >= 0.99,
            bounceOffset: 0,
            bounceXOffset: 0
          };
        }
        this.burstSummary = this.burstShots.length ? computeSummary(this.burstShots) : null;
        this.draw();
        this.rafId = requestAnimationFrame(frame);
      } else {
        this.burstShots = planned;
        this.burstSummary = computeSummary(planned);
        this.lastShot = { ...planned[planned.length - 1], stochastic: true };
        this.activeFlight = null;
        this.ballInCup = true;
        this.bandVibration = 0;
        this.stopImpactFlash = 0;
        this.armAngleDeg = startAngle;
        this.rafId = null;
        this.activeAnimKind = null;
        this.#notifySettings('burst');
        this.draw();
        onDone?.();
      }
    };
    this.rafId = requestAnimationFrame(frame);
  }

  reset() {
    this.stopTour();
    this.cancelAnimations();
    this.clearBatch({ redraw: false });
    this.targetM = null;
    this.highlighted = 'all';
    this.hovered = null;
    this.dragging = null;
    this.settings = this.#centreFromLevels();
    this.armAngleDeg = this.settings.pullBackAngle;
    this.lastShot = null;
    this.burstShots = [];
    this.burstSummary = null;
    this.comparisonShots = [];
    this.comparisonBadge = null;
    this.shotPhase = null;
    this.#snapScale();
    this.onHighlightChange('all');
    this.#notifySettings('reset');
    this.draw();
  }

  /* --------------------------------------------------------- pointer input */

  #pointerPos(e) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  #hitTest(px, py) {
    const handles = this.#getHandles();
    let best = null;
    let bestDist = Infinity;
    for (const id of HANDLE_PRIORITY) {
      const h = handles[id];
      const d = Math.hypot(px - h.x, py - h.y);
      if (d <= h.r && d < bestDist) {
        best = id;
        bestDist = d;
      }
    }
    return best;
  }

  #applyDrag(id, px, py) {
    const L = this.#computeLayout();
    const dx = px - L.cx;
    const dy = L.cy - py;
    const degFromPivot = () => {
      let deg = Math.atan2(dy, dx) / DEG;
      if (deg < -90) deg += 360;
      return deg;
    };

    if (id === 'A') {
      const deg = degFromPivot();
      this.settings.pullBackAngle = snapToStep(deg, FACTOR_BOUNDS.pullBackAngle);
      this.armAngleDeg = this.settings.pullBackAngle;
    } else if (id === 'B') {
      const deg = degFromPivot();
      this.settings.stopAngle = snapToStep(deg, FACTOR_BOUNDS.stopAngle);
    } else if (id === 'C') {
      const t = clamp((L.slotBottom - py) / (L.slotBottom - L.slotTop), 0, 1);
      this.settings.bungeePosition = snapToStep(1 + t * 4, FACTOR_BOUNDS.bungeePosition);
    } else if (id === 'D') {
      const rad = this.settings.pullBackAngle * DEG;
      const proj = dx * Math.cos(rad) + dy * Math.sin(rad);
      const ratio = proj / L.armPx;
      this.settings.armHole = snapToStep((ratio - 0.5) / 0.1, FACTOR_BOUNDS.armHole);
    } else if (id === 'E') {
      const deg = degFromPivot();
      const offset = (deg - this.settings.stopAngle) / 1.5;
      this.settings.pinElevation = snapToStep(offset, FACTOR_BOUNDS.pinElevation);
    }

    this.burstShots = [];
    this.burstSummary = null;
    this.comparisonShots = [];
    this.comparisonBadge = null;
    this.lastShot = null;
    this.shotPhase = null;
    this.#stepScaleSmooth();
    this.#notifySettings('drag');
    this.draw();
  }

  #bindPointerEvents() {
    this.canvas.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      if (this.batchState) {
        e.preventDefault();
        this.clearBatch();
        return;
      }
      const { x, y } = this.#pointerPos(e);
      const hit = this.#hitTest(x, y);
      if (!hit) return;
      e.preventDefault();
      if (this.welcomeTimer !== null) {
        clearTimeout(this.welcomeTimer);
        this.welcomeTimer = null;
      }
      this.sweepRestore = null;
      this.stopTour();
      this.cancelAnimations();
      this.dragging = hit;
      this.highlighted = hit;
      this.onHighlightChange(hit);
      this.canvas.setPointerCapture?.(e.pointerId);
      this.canvas.style.cursor = 'grabbing';
      this.#applyDrag(hit, x, y);
    });

    this.canvas.addEventListener('pointermove', e => {
      if (this.batchState) {
        if (this.hovered !== null) this.hovered = null;
        this.canvas.style.cursor = 'pointer';
        return;
      }
      const { x, y } = this.#pointerPos(e);
      if (this.dragging) {
        this.#applyDrag(this.dragging, x, y);
        return;
      }
      const hit = this.#hitTest(x, y);
      if (hit !== this.hovered) {
        this.hovered = hit;
        this.canvas.style.cursor = hit ? 'grab' : 'default';
        this.draw();
      }
    });

    const endDrag = () => {
      if (!this.dragging) return;
      this.dragging = null;
      this.canvas.style.cursor = this.hovered ? 'grab' : 'default';
      this.draw();
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);
    this.canvas.addEventListener('pointerleave', () => {
      if (!this.dragging && this.hovered) {
        this.hovered = null;
        this.canvas.style.cursor = 'default';
        this.draw();
      }
    });

    this.canvas.addEventListener('dblclick', e => {
      if (this.batchState) return;
      const { x, y } = this.#pointerPos(e);
      if (this.#hitTest(x, y) === 'A' || this.#hitTest(x, y) === 'D') {
        this.fireTestShot({ stochastic: true });
      }
    });
  }

  /* ------------------------------------------------------------- rendering */

  draw() {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const p = this.#palette();
    const L = this.#computeLayout();
    const s = this.settings;
    const levels = Object.fromEntries(this.getCodingLevels().map(f => [f.letter, f]));
    const effStop = effectiveStopAngle(s.stopAngle, s.pinElevation);
    const nominal = calculateLaunch(s.pullBackAngle, s.stopAngle, s.bungeePosition, s.armHole, s.pinElevation);
    const sigma = predictSigma(s, this.getNoiseScale());
    const energy = storedEnergyJ(s);
    const focus = this.dragging || this.highlighted;
    const isDimmed = id => focus !== 'all' && focus !== id && !this.dragging;

    ctx.clearRect(0, 0, L.W, L.H);

    // 1. Studio sky, subtle grid, ground & horizon.
    const sky = ctx.createLinearGradient(0, 0, 0, L.groundY);
    sky.addColorStop(0, p.skyTop);
    sky.addColorStop(1, p.skyBottom);
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, L.W, L.groundY);

    ctx.strokeStyle = p.gridLine;
    ctx.lineWidth = 1;
    const gridStep = 40;
    ctx.beginPath();
    for (let x = L.cx % gridStep; x < L.W; x += gridStep) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, L.groundY);
    }
    for (let y = L.groundY % gridStep; y < L.groundY; y += gridStep) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(L.W, y + 0.5);
    }
    ctx.stroke();

    const gnd = ctx.createLinearGradient(0, L.groundY, 0, L.H);
    gnd.addColorStop(0, p.groundTop);
    gnd.addColorStop(1, p.groundBottom);
    ctx.fillStyle = gnd;
    ctx.fillRect(0, L.groundY, L.W, L.H - L.groundY);

    ctx.strokeStyle = p.horizon;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, L.groundY);
    ctx.lineTo(L.W, L.groundY);
    ctx.stroke();

    // Soft cast ground shadow under catapult base.
    ctx.fillStyle = p.shadow;
    ctx.beginPath();
    ctx.ellipse(L.cx + L.armPx * 0.14, L.groundY + 3, L.armPx * 0.62, 6, 0, 0, Math.PI * 2);
    ctx.fill();

    // 2. Yellow steel measuring tape + 3D housing at 0 m.
    this.#drawMeasuringTape(ctx, L, p, nominal, sigma);

    // 2b. Optional Step 2 target marker line on the shared tape.
    this.#drawTargetMarker(ctx, L, p);

    const batch = this.batchState;
    if (batch) {
      // 3. Mechanical catapult posed at the batch's mean stop angle, bungee & arm hole.
      this.#drawFrameAndProtractor(ctx, L, p, levels, 'all', { stopAngleOverride: batch.baseStopAngle });
      this.#drawBaseAndTower(ctx, L, p, levels, 0, 'all');
      if (batch.phase === 'swing') {
        this.#drawMotionAndGhostArm(ctx, L, p);
      }
      this.#drawArmAndCup(ctx, L, p, levels, 'all', { armHoleOverride: batch.armHole });
      this.#drawBungeeCord(ctx, L, p, levels, 'all', { bungeeOverride: batch.bungeePosition });
      this.#drawPinsAndPivot(ctx, L, p, levels, batch.stopAngle, 'all', { stopAngleOverride: batch.baseStopAngle });

      // 4. Unified DOE batch trajectories, flying/landed balls, stacked #id flags & HUD.
      this.#drawBatchOverlay(ctx, L, p, batch);
      this.#drawBatchHud(ctx, L, p, batch);
      return;
    }

    // 3. Predicted Y ± 2σ ghost arc, Gaussian bell curve & burst shots.
    this.#drawPredictionsAndBursts(ctx, L, p, nominal, sigma, isDimmed('Y'));

    // 3b. Side-by-side Low (-1) vs High (+1) comparison shots (when active).
    this.#drawComparisonShots(ctx, L, p);

    // 4. Mechanical catapult: rear cheek (2.5D depth) -> front protractor cheek -> DOE arcs.
    this.#drawFrameAndProtractor(ctx, L, p, levels, focus);

    // 5. Base plate, bungee tower, 1-5 scale & stored energy bar.
    this.#drawBaseAndTower(ctx, L, p, levels, energy, focus);

    // 5b. Arm motion-blur sweep wedge (during power swing) & ghost arm at release.
    this.#drawMotionAndGhostArm(ctx, L, p);

    // 6. Throwing arm, 1-5 holes, cup & ball (if loaded).
    this.#drawArmAndCup(ctx, L, p, levels, focus);

    // 7. Elastic multi-strand bungee cord (with harmonic twang!).
    this.#drawBungeeCord(ctx, L, p, levels, focus);

    // 8. Stop bumper rod (B), ruby elevation pin (E), pivot hub bolt.
    this.#drawPinsAndPivot(ctx, L, p, levels, effStop, focus);

    // 9. Interactive drag-handle rings & active floating badge.
    this.#drawHandlesAndBadge(ctx, L, p, levels, focus);

    // 10. Flying / bouncing / landed ball + strobe snapshots + apex + 10x reading loupe.
    this.#drawFlightAndLoupe(ctx, L, p);

    // 10b. Tangential release velocity vector (v₀ @ θ).
    this.#drawReleaseVelocityCue(ctx, L, p);

    // 11. Top-right Telemetry HUD card & top-left 4-stage Physics Chain Pill.
    this.#drawTelemetryHud(ctx, L, p, nominal, sigma);
    this.#drawPhysicsPhasePill(ctx, L, p);
  }

  #drawTargetMarker(ctx, L, p) {
    if (!(this.targetM > 0)) return;
    const tx = L.xFromMeters(this.targetM);
    if (tx < L.cx + 4 || tx > L.tapeEndX) return;
    ctx.save();
    const label = `Target ${fmtNum(this.targetM, 1)} m`;
    ctx.font = '700 9.5px Inter, system-ui, sans-serif';
    const tw = ctx.measureText(label).width + 14;
    const hudLeft = this.batchState ? (L.W - 262 - 8) : (L.W - 224);
    const underHud = (tx + tw / 2 > hudLeft) || (hudLeft - tw < L.cx + 42);
    const by = underHud ? (this.batchState ? 76 : 98) : 44;
    const maxBx = underHud ? (L.tapeEndX - tw) : Math.max(L.cx + 42, hudLeft - tw);
    const bx = clamp(tx - tw / 2, L.cx + 42, Math.max(L.cx + 42, maxBx));

    ctx.strokeStyle = p.warning;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(tx, by + 20);
    ctx.lineTo(tx, L.groundY + 24);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = p.badgeBg;
    ctx.strokeStyle = p.warning;
    ctx.lineWidth = 1.3;
    roundRectPath(ctx, bx, by, tw, 18, 4);
    ctx.fill();
    ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillStyle = p.warningText;
    ctx.fillText(label, bx + tw / 2, by + 12.2);
    ctx.restore();
  }

  #drawBatchOverlay(ctx, L, p, batch) {
    if (batch.phase === 'swing') return;

    const landedGroups = new Map();
    batch.shots.forEach((shot, idx) => {
      const proj = this.#projectTrajectory(L, shot.launch, shot.distance, 48, shot.config?.armHole ?? batch.armHole);
      const flightTime = Math.max(1e-4, shot.launch.flightTime);
      const landed = batch.phase === 'settled' || batch.simTime >= flightTime;
      const frac = landed ? 1 : clamp(batch.simTime / flightTime, 0, 1);
      const maxIdx = Math.floor(frac * (proj.pts.length - 1));

      ctx.save();
      ctx.strokeStyle = shot.color || p.accent;
      ctx.lineWidth = batch.shots.length > 10 ? 1.85 : 2.3;
      ctx.globalAlpha = batch.shots.length > 12 ? 0.72 : 0.88;
      ctx.beginPath();
      ctx.moveTo(proj.pts[0].x, proj.pts[0].y);
      for (let i = 1; i <= maxIdx; i++) ctx.lineTo(proj.pts[i].x, proj.pts[i].y);
      const head = proj.atProgress(frac);
      ctx.lineTo(head.x, head.y);
      ctx.stroke();

      ctx.globalAlpha = 1;
      if (landed) {
        const lx = proj.landSX;
        const ly = proj.landSY;
        this.#drawBall(ctx, lx, ly, batch.shots.length > 12 ? 4.4 : 5.2, shot.color || p.accent, '#ffffff', shot.color || p.accent);
        const idKey = String(shot.config?.id ?? idx + 1);
        if (!landedGroups.has(idKey)) landedGroups.set(idKey, []);
        landedGroups.get(idKey).push({ px: lx, stemFromY: ly, color: shot.color || p.accent, id: idKey });
      } else {
        this.#drawBall(ctx, head.x, head.y, 5.5, shot.color || p.accent, '#ffffff', shot.color || p.accent);
      }
      ctx.restore();
    });

    if (landedGroups.size === 0) return;

    // Group repeated shots from the same config ID into one flag (e.g. Lab 0 #1 (×20)) to avoid label pile-ups.
    const flags = [];
    for (const [id, items] of landedGroups.entries()) {
      if (items.length > 1) {
        const meanPx = items.reduce((s, it) => s + it.px, 0) / items.length;
        const minY = Math.min(...items.map(it => it.stemFromY));
        flags.push({ px: meanPx, stemFromY: minY, color: items[0].color, label: `#${id} (×${items.length})` });
      } else {
        flags.push({ px: items[0].px, stemFromY: items[0].stemFromY, color: items[0].color, label: `#${id}` });
      }
    }

    flags.sort((a, b) => a.px - b.px);
    const lastPxAtLevel = [];
    const stacks = new Array(flags.length).fill(0);
    flags.forEach((f, idx) => {
      let level = 0;
      while (level < lastPxAtLevel.length && f.px - lastPxAtLevel[level] < 40) level++;
      lastPxAtLevel[level] = f.px;
      stacks[idx] = level;
    });

    flags.forEach((f, idx) => {
      const level = stacks[idx];
      const flagY = L.groundY - 30 - Math.min(level, 7) * 17;
      ctx.save();
      ctx.strokeStyle = f.color;
      ctx.lineWidth = 1.1;
      ctx.globalAlpha = 0.65;
      ctx.beginPath();
      ctx.moveTo(f.px, f.stemFromY);
      ctx.lineTo(f.px, flagY + 13);
      ctx.stroke();
      ctx.globalAlpha = 1;

      ctx.font = '700 8.5px Inter, system-ui, sans-serif';
      const tw = Math.max(20, ctx.measureText(f.label).width + 8);
      const fx = clamp(f.px - tw / 2, 6, L.W - tw - 6);
      ctx.fillStyle = p.badgeBg;
      ctx.strokeStyle = f.color;
      ctx.lineWidth = 1;
      roundRectPath(ctx, fx, flagY, tw, 13, 3);
      ctx.fill();
      ctx.stroke();
      ctx.textAlign = 'center';
      ctx.fillStyle = p.textPrimary;
      ctx.fillText(f.label, fx + tw / 2, flagY + 9.4);
      ctx.restore();
    });
  }

  #drawBatchHud(ctx, L, p, batch) {
    const w = 248;
    const h = 58;
    const x = L.W - w - 14;
    const y = 12;

    ctx.save();
    ctx.fillStyle = p.badgeBg;
    ctx.strokeStyle = p.accent;
    ctx.lineWidth = 1.25;
    roundRectPath(ctx, x, y, w, h, 8);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.font = '700 9.6px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.isLight ? p.accentStrong : p.accent;
    ctx.fillText(
      `DOE BATCH · ${batch.configCount} config${batch.configCount === 1 ? '' : 's'} · ${batch.allCount} shot${batch.allCount === 1 ? '' : 's'}`,
      x + 11, y + 17
    );

    ctx.font = '700 12px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.textPrimary;
    ctx.fillText(`Mean ${batch.meanDist.toFixed(2)} m`, x + 11, y + 35);
    ctx.textAlign = 'right';
    ctx.font = '600 10px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.textSecondary;
    ctx.fillText(`${batch.minDist.toFixed(1)}–${batch.maxDist.toFixed(1)} m`, x + w - 11, y + 35);

    ctx.textAlign = 'left';
    ctx.font = '500 9.1px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.textSecondary;
    const targetBit = this.targetM !== null ? ` · Target ${fmtNum(this.targetM, 1)} m` : '';
    const statusBit = batch.phase === 'swing' ? 'Launching…' : batch.phase === 'flight' ? 'In flight…' : `${batch.shots.length} trajectory line${batch.shots.length === 1 ? '' : 's'} shown`;
    ctx.fillText(`${statusBit}${targetBit}`, x + 11, y + 49);
    ctx.restore();
  }

  #drawMeasuringTape(ctx, L, p, nominal, sigma) {
    const tapeY = L.groundY + 2;
    const tapeH = 22;
    const tapeW = L.tapeEndX - L.cx;

    // Steel tape body with metallic sheen.
    const tapeGrad = ctx.createLinearGradient(0, tapeY, 0, tapeY + tapeH);
    tapeGrad.addColorStop(0, '#fde047');
    tapeGrad.addColorStop(0.55, p.tapeFill);
    tapeGrad.addColorStop(1, '#ca8a04');
    ctx.fillStyle = tapeGrad;
    roundRectPath(ctx, L.cx - 2, tapeY, tapeW + 2, tapeH, 3);
    ctx.fill();
    ctx.strokeStyle = p.tapeStroke;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Precision ticks: 0.2 m minor, 1 m medium, 2 m major labelled.
    const maxM = this.displayMaxRangeM;
    const labelStep = maxM > 28 ? 5 : 2;
    const totalFifths = Math.floor(maxM * 5);
    ctx.font = '700 10px Inter, system-ui, sans-serif';
    for (let i = 0; i <= totalFifths; i++) {
      const m = i * 0.2;
      const x = L.xFromMeters(m);
      if (x > L.tapeEndX - 4) break;
      const isUnit = i % 5 === 0;
      const isMajor = isUnit && (Math.round(m) % labelStep === 0);
      const tickH = isMajor ? 10 : isUnit ? 7 : 4;
      ctx.strokeStyle = p.tapeInk;
      ctx.lineWidth = isMajor ? 1.4 : isUnit ? 1 : 0.65;
      ctx.globalAlpha = isUnit ? 0.92 : 0.52;
      ctx.beginPath();
      ctx.moveTo(x, tapeY);
      ctx.lineTo(x, tapeY + tickH);
      ctx.stroke();
      if (isMajor) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = p.tapeInk;
        if (m === 0) {
          ctx.textAlign = 'left';
          ctx.fillText('0m', L.cx + 4, tapeY + 19);
        } else {
          ctx.textAlign = 'center';
          ctx.fillText(`${Math.round(m)}`, x, tapeY + 19);
        }
      }
    }
    ctx.textAlign = 'center';
    ctx.globalAlpha = 1;

    // Compact 3D tape-measure housing anchored left of 0 m so '0m' is fully readable.
    const hx = L.cx - 28;
    const hy = tapeY - 1;
    const hGrad = ctx.createLinearGradient(hx, hy, hx + 26, hy + 24);
    hGrad.addColorStop(0, p.accentStrong);
    hGrad.addColorStop(1, p.housingFill);
    ctx.fillStyle = hGrad;
    roundRectPath(ctx, hx, hy, 26, 24, 6);
    ctx.fill();
    ctx.strokeStyle = p.isLight ? 'rgba(15,23,42,0.35)' : 'rgba(255,255,255,0.28)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(hx + 13, hy + 12, 4.5, 0, Math.PI * 2);
    ctx.fill();

    // Dimension arrow beneath tape from 0 m to batch mean (in Batch View) or target Y (nominal / last shot).
    const batch = this.batchState;
    const refM = batch
      ? batch.meanDist
      : (this.lastShot ? this.lastShot.distance : (nominal.valid ? nominal.distance : null));
    if (refM !== null && refM > 0.2) {
      const x2 = clamp(L.xFromMeters(refM), L.cx + 12, L.tapeEndX);
      const ay = tapeY + tapeH + 16;
      const color = batch ? p.accent : (this.lastShot ? p.success : p.accent);
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(L.cx + 4, ay);
      ctx.lineTo(x2 - 4, ay);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(L.cx, ay);
      ctx.lineTo(L.cx + 8, ay - 3.5);
      ctx.lineTo(L.cx + 8, ay + 3.5);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(x2, ay);
      ctx.lineTo(x2 - 8, ay - 3.5);
      ctx.lineTo(x2 - 8, ay + 3.5);
      ctx.closePath();
      ctx.fill();

      let label = batch
        ? `Batch mean = ${batch.meanDist.toFixed(2)} m  (${batch.minDist.toFixed(1)}–${batch.maxDist.toFixed(1)} m · distance from pivot)`
        : this.lastShot
          ? `Y = ${this.lastShot.distance.toFixed(2)} m (nominal Ŷ = ${nominal.distance.toFixed(2)} m)`
          : `Ŷ = ${nominal.distance.toFixed(2)} m  ±  σ ${sigma.toFixed(2)} m  (distance from pivot)`;
      ctx.font = '700 11px Inter, system-ui, sans-serif';
      if (batch && ctx.measureText(label).width > L.W - 20) {
        label = `Batch mean = ${batch.meanDist.toFixed(2)} m (${batch.minDist.toFixed(1)}–${batch.maxDist.toFixed(1)} m)`;
      }
      const halfW = ctx.measureText(label).width / 2;
      const minMid = Math.max(8 + halfW, L.cx + halfW);
      const maxMid = L.W - 8 - halfW;
      const midX = minMid <= maxMid ? clamp((L.cx + x2) / 2, minMid, maxMid) : L.W / 2;
      ctx.fillStyle = batch ? p.textPrimary : (this.lastShot ? p.successText : p.textPrimary);
      ctx.fillText(label, midX, ay + 15);
    }
  }

  #drawPredictionsAndBursts(ctx, L, p, nominal, sigma, dimmed) {
    ctx.save();
    ctx.globalAlpha = dimmed ? 0.25 : 1;

    // Predicted ghost trajectory arc for nominal settings.
    if (nominal.valid) {
      const proj = this.#projectTrajectory(L, nominal, nominal.distance, 48);
      ctx.strokeStyle = p.success;
      ctx.lineWidth = this.highlighted === 'Y' ? 2.6 : 1.9;
      ctx.globalAlpha = dimmed ? 0.18 : (this.burstShots.length ? 0.35 : 0.72);
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      proj.pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = dimmed ? 0.25 : 1;

      // Gaussian probability bell curve anchored on tape measure at Ŷ.
      const muX = L.xFromMeters(nominal.distance);
      const halfSpanPx = Math.max(2, 2.5 * sigma * L.pxPerM);
      if (sigma > 0.005) {
        const bellH = this.highlighted === 'Y' ? 56 : 42;
        ctx.beginPath();
        ctx.moveTo(muX - halfSpanPx, L.groundY);
        for (let i = 0; i <= 44; i++) {
          const z = -2.5 + (i / 44) * 5;
          const bx = muX + (z / 2.5) * halfSpanPx;
          const by = L.groundY - Math.exp(-0.5 * z * z) * bellH;
          ctx.lineTo(bx, by);
        }
        ctx.lineTo(muX + halfSpanPx, L.groundY);
        ctx.closePath();
        ctx.fillStyle = p.successBg;
        ctx.fill();
        ctx.strokeStyle = p.success;
        ctx.lineWidth = 1.6;
        ctx.stroke();

        // ±σ horizontal error bar directly along ground line.
        const sx1 = muX - sigma * L.pxPerM;
        const sx2 = muX + sigma * L.pxPerM;
        ctx.strokeStyle = p.success;
        ctx.lineWidth = 3.5;
        ctx.globalAlpha = dimmed ? 0.2 : 0.5;
        ctx.beginPath();
        ctx.moveTo(sx1, L.groundY);
        ctx.lineTo(sx2, L.groundY);
        ctx.stroke();
        ctx.globalAlpha = dimmed ? 0.25 : 1;
      } else {
        // Deterministic spike when noise scale = 0.
        ctx.strokeStyle = p.success;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(muX, L.groundY);
        ctx.lineTo(muX, L.groundY - 40);
        ctx.stroke();
      }

      // Ŷ ± σ flag above the bell curve peak.
      if (!this.lastShot && !this.burstShots.length && !this.comparisonShots.length) {
        const flagY = L.groundY - (sigma > 0.005 ? (this.highlighted === 'Y' ? 76 : 62) : 60);
        ctx.fillStyle = p.success;
        roundRectPath(ctx, muX - 38, flagY, 76, 18, 4);
        ctx.fill();
        ctx.font = '700 9.5px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = '#ffffff';
        ctx.fillText(`Ŷ ${nominal.distance.toFixed(2)} m`, muX, flagY + 12.5);
      }
    }

    // Persistent 5-shot stochastic burst arcs & pins.
    if (this.burstShots.length) {
      for (const b of this.burstShots) {
        const proj = this.#projectTrajectory(L, b.launch, b.distance, 38);
        ctx.strokeStyle = b.color;
        ctx.lineWidth = 1.6;
        ctx.globalAlpha = 0.55;
        ctx.beginPath();
        proj.pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
        ctx.stroke();
        ctx.globalAlpha = 1;
        this.#drawBall(ctx, proj.landSX, L.groundY - 5, 5, b.color, '#ffffff');
      }
      if (this.burstSummary) {
        const bx = clamp(L.xFromMeters(this.burstSummary.mean), L.cx + 120, L.W - 108);
        const by = L.groundY - 82;
        ctx.fillStyle = p.badgeBg;
        ctx.strokeStyle = p.success;
        ctx.lineWidth = 1.4;
        roundRectPath(ctx, bx - 88, by, 176, 34, 6);
        ctx.fill();
        ctx.stroke();
        ctx.textAlign = 'center';
        ctx.font = '700 10px Inter, system-ui, sans-serif';
        ctx.fillStyle = p.successText;
        ctx.fillText(`${this.burstSummary.count}-shot burst (emergent σ)`, bx, by + 13);
        ctx.font = '600 9.5px Inter, system-ui, sans-serif';
        ctx.fillStyle = p.textPrimary;
        ctx.fillText(`Ȳ = ${this.burstSummary.mean.toFixed(2)} m · s = ${this.burstSummary.sd.toFixed(2)} m`, bx, by + 27);
      }
    }

    ctx.restore();
  }

  #drawComparisonShots(ctx, L, p) {
    if (!this.comparisonShots.length) return;
    const strobeFracs = [0.18, 0.36, 0.54, 0.72, 0.88];
    ctx.save();
    for (const c of this.comparisonShots) {
      if (c.dud || !c.launch?.valid) continue;
      const proj = this.#projectTrajectory(L, c.launch, c.distance, 44, c.armHole);
      ctx.strokeStyle = c.color;
      ctx.lineWidth = 2.4;
      ctx.globalAlpha = 0.88;
      ctx.setLineDash(c.strokeDash || []);
      ctx.beginPath();
      proj.pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
      ctx.stroke();
      ctx.setLineDash([]);

      for (const f of strobeFracs) {
        const sp = proj.atProgress(f);
        ctx.globalAlpha = 0.28;
        ctx.fillStyle = c.color;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, L.ballR * 0.56, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.globalAlpha = 1;
      const landX = proj.landSX;
      this.#drawBall(ctx, landX, L.groundY - L.ballR, L.ballR * 0.92, c.color, '#ffffff', c.color);
      this.#drawMicroChip(ctx, landX, L.groundY - L.ballR - 18, c.tag, c.color);
    }

    if (this.comparisonBadge) {
      const b = this.comparisonBadge;
      const cw = 266;
      const ch = 66;
      const cxCard = L.W - cw - 14;
      const cyCard = 72;
      ctx.fillStyle = p.badgeBg;
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1.5;
      roundRectPath(ctx, cxCard, cyCard, cw, ch, 9);
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.font = '700 10px Inter, system-ui, sans-serif';
      ctx.fillStyle = p.textSecondary;
      ctx.fillText(`${b.factor}  (−1 vs +1 COMPARISON)`, cxCard + 12, cyCard + 18);

      const lowText = b.dLow !== null ? `${b.dLow.toFixed(2)} m` : 'Dud';
      const highText = b.dHigh !== null ? `${b.dHigh.toFixed(2)} m` : 'Dud';
      ctx.font = '700 11px Inter, system-ui, sans-serif';
      ctx.fillStyle = '#38bdf8';
      ctx.fillText(`−1 (${b.lowLabel}): ${lowText}`, cxCard + 12, cyCard + 36);
      ctx.fillStyle = '#f59e0b';
      ctx.fillText(`+1 (${b.highLabel}): ${highText}`, cxCard + 12, cyCard + 53);

      if (b.deltaY !== null) {
        const sign = b.deltaY >= 0 ? '+' : '';
        ctx.textAlign = 'right';
        ctx.font = '800 13px Inter, system-ui, sans-serif';
        ctx.fillStyle = p.successText;
        ctx.fillText(`ΔY ${sign}${b.deltaY.toFixed(2)} m`, cxCard + cw - 12, cyCard + 44);
      }
    }
    ctx.restore();
  }

  #drawMotionAndGhostArm(ctx, L, p) {
    // Motion-blur sweep wedge during accelerated power swing.
    if (this.armTrailAngles.length >= 2) {
      const oldest = this.armTrailAngles[0];
      const newest = this.armAngleDeg;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(L.cx, L.cy);
      ctx.arc(L.cx, L.cy, L.armPx + 8, -oldest * DEG, -newest * DEG, oldest < newest);
      ctx.closePath();
      ctx.fillStyle = p.warning;
      ctx.globalAlpha = 0.2;
      ctx.fill();

      for (let i = 0; i < this.armTrailAngles.length - 1; i++) {
        const ang = this.armTrailAngles[i];
        const frac = (i + 1) / this.armTrailAngles.length;
        const [tx, ty] = L.pt(L.armPx + 6, ang);
        ctx.strokeStyle = p.woodLight;
        ctx.lineWidth = 10 * (0.55 + frac * 0.45);
        ctx.lineCap = 'round';
        ctx.globalAlpha = frac * 0.22;
        ctx.beginPath();
        ctx.moveTo(L.cx, L.cy);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Translucent ghost arm held at the stop release angle while ball flies.
    if (this.ghostReleaseAngle !== null && this.activeFlight && !this.activeFlight.landed) {
      const [gx, gy] = L.pt(L.armPx + 8, this.ghostReleaseAngle);
      ctx.save();
      ctx.strokeStyle = p.woodLight;
      ctx.lineWidth = 11;
      ctx.lineCap = 'round';
      ctx.globalAlpha = 0.26;
      ctx.beginPath();
      ctx.moveTo(L.cx, L.cy);
      ctx.lineTo(gx, gy);
      ctx.stroke();
      ctx.restore();
    }
  }

  #drawFrameAndProtractor(ctx, L, p, levels, focus, { stopAngleOverride = null } = {}) {
    const { cx, cy, rCheek, rStop, rPullArc, rPin } = L;
    const s = this.settings;
    const baseStop = stopAngleOverride ?? s.stopAngle;
    const arcCheek = r => {
      const [sx, sy] = L.pt(r, 62);
      ctx.beginPath();
      ctx.moveTo(cx + r * 0.48, cy + 6);
      ctx.lineTo(sx, sy);
      ctx.arc(cx, cy, r, -62 * DEG, -180 * DEG, true);
      ctx.lineTo(cx - r, cy + 6);
      ctx.closePath();
    };

    // Rear cheek plate offset for 2.5D thickness.
    ctx.save();
    ctx.translate(6, -5);
    arcCheek(rCheek);
    ctx.fillStyle = p.cheekBack;
    ctx.fill();
    ctx.strokeStyle = p.woodDark;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();

    // Front protractor cheek plate.
    arcCheek(rCheek);
    ctx.fillStyle = p.cheekFill;
    ctx.fill();
    ctx.strokeStyle = p.cheekStroke;
    ctx.lineWidth = 2;
    ctx.stroke();

    // Engraved protractor ticks: every 2° minor, 10° major, 30° labelled (90°, 120°, 150°, 180°).
    ctx.textAlign = 'center';
    for (let deg = 90; deg <= 180; deg += 2) {
      const isMajor = deg % 10 === 0;
      const isLabel = deg % 30 === 0;
      const [x1, y1] = L.pt(rCheek - 2, deg);
      const [x2, y2] = L.pt(rCheek - (isMajor ? 10 : 5), deg);
      ctx.strokeStyle = p.protractorInk;
      ctx.lineWidth = isMajor ? 1.3 : 0.7;
      ctx.globalAlpha = isMajor ? 0.9 : 0.45;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (isLabel) {
        const [lx, ly] = L.pt(rCheek - 30, deg);
        ctx.globalAlpha = 0.92;
        ctx.font = '700 8.5px Inter, system-ui, sans-serif';
        ctx.fillStyle = p.protractorInk;
        ctx.fillText(`${deg}°`, lx, ly + 3);
      }
    }
    ctx.globalAlpha = 1;

    // Dashed extension 180°..200° past horizontal.
    ctx.strokeStyle = p.protractorInk;
    ctx.lineWidth = 1.2;
    ctx.globalAlpha = 0.5;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.arc(cx, cy, rCheek, -180 * DEG, -200 * DEG, true);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    // Recessed curved stop slot (90°..120°) for B.
    ctx.strokeStyle = p.isLight ? 'rgba(51,65,85,0.28)' : 'rgba(15,23,42,0.75)';
    ctx.lineWidth = 8;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy, rStop, -90 * DEG, -120 * DEG, true);
    ctx.stroke();

    // Factor B DOE range overlay on stop slot.
    if (levels.B) {
      const bAlpha = focus === 'all' || focus === 'B' ? 0.95 : 0.25;
      ctx.save();
      ctx.globalAlpha = bAlpha;
      ctx.strokeStyle = p.warning;
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(cx, cy, rStop, -levels.B.low * DEG, -levels.B.high * DEG, true);
      ctx.stroke();
      if (focus === 'B') {
        const [lx, ly] = L.pt(rStop + 14, levels.B.low);
        const [hx, hy] = L.pt(rStop + 14, levels.B.high);
        this.#drawMicroChip(ctx, lx, ly, '−1', p.warning);
        this.#drawMicroChip(ctx, hx, hy, '+1', p.warning);
      }
      ctx.restore();
    }

    // Factor A outer pull-back arc + DOE range sector.
    if (levels.A) {
      const aAlpha = focus === 'all' || focus === 'A' ? 1 : 0.18;
      ctx.save();
      ctx.globalAlpha = aAlpha;
      ctx.strokeStyle = p.border;
      ctx.lineWidth = 2.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(cx, cy, rPullArc, -90 * DEG, -200 * DEG, true);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, rPullArc, -levels.A.low * DEG, -levels.A.high * DEG, true);
      ctx.closePath();
      ctx.fillStyle = p.accentSoft;
      ctx.fill();

      ctx.strokeStyle = p.accent;
      ctx.lineWidth = focus === 'A' ? 5 : 3.5;
      ctx.beginPath();
      ctx.arc(cx, cy, rPullArc, -levels.A.low * DEG, -levels.A.high * DEG, true);
      ctx.stroke();

      if (focus === 'A') {
        const [lx, ly] = L.pt(rPullArc + 14, levels.A.low);
        const [hx, hy] = L.pt(rPullArc + 14, levels.A.high);
        this.#drawMicroChip(ctx, lx, ly, '−1', p.accent);
        this.#drawMicroChip(ctx, hx, hy, '+1', p.accent);
      }
      ctx.restore();
    }

    // Factor E pin elevation offset sector above B.
    if (levels.E) {
      const eLow = baseStop + 1.5 * levels.E.low;
      const eHigh = baseStop + 1.5 * levels.E.high;
      ctx.save();
      ctx.globalAlpha = focus === 'all' || focus === 'E' ? 1 : 0.2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, rPin, -eLow * DEG, -eHigh * DEG, true);
      ctx.closePath();
      ctx.fillStyle = p.dangerBg;
      ctx.fill();
      ctx.strokeStyle = p.danger;
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(cx, cy, rPin, -eLow * DEG, -eHigh * DEG, true);
      ctx.stroke();
      for (let n = 1; n <= 5; n++) {
        const [nx, ny] = L.pt(rPin, baseStop + 1.5 * n);
        ctx.fillStyle = p.danger;
        ctx.beginPath();
        ctx.arc(nx, ny, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
      if (focus === 'E') {
        const [lx, ly] = L.pt(rPin + 14, eLow);
        const [hx, hy] = L.pt(rPin + 14, eHigh);
        this.#drawMicroChip(ctx, lx, ly, '−1', p.danger);
        this.#drawMicroChip(ctx, hx, hy, '+1', p.danger);
      }
      ctx.restore();
    }
  }

  #drawBaseAndTower(ctx, L, p, levels, energy, focus) {
    const { cx, cy, armPx, towerX, towerW, towerTop, towerBottom, towerCenterX, slotTop, slotBottom } = L;
    const baseLeft = Math.round(cx - armPx * 0.56);
    const baseRight = Math.round(towerX + towerW + 18);
    const baseW = baseRight - baseLeft;
    const baseY = cy + 4;
    const baseH = 17;

    // Beveled upright bungee tower (wooden post).
    const towerGrad = ctx.createLinearGradient(towerX, 0, towerX + towerW, 0);
    towerGrad.addColorStop(0, p.woodLight);
    towerGrad.addColorStop(0.55, p.woodMid);
    towerGrad.addColorStop(1, p.woodDark);
    ctx.fillStyle = towerGrad;
    roundRectPath(ctx, towerX, towerTop, towerW, towerBottom - towerTop, 4);
    ctx.fill();
    ctx.strokeStyle = p.woodStroke;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Recessed vertical steel slot.
    ctx.fillStyle = p.isLight ? '#334155' : '#0b1120';
    roundRectPath(ctx, towerCenterX - 3, slotTop - 2, 6, slotBottom - slotTop + 4, 3);
    ctx.fill();

    // Highlighted DOE range on C tower slot.
    if (levels.C) {
      const yLow = L.anchorYAt(levels.C.low);
      const yHigh = L.anchorYAt(levels.C.high);
      ctx.save();
      ctx.globalAlpha = focus === 'all' || focus === 'C' ? 0.9 : 0.25;
      ctx.strokeStyle = p.bandStroke;
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(towerCenterX, yLow);
      ctx.lineTo(towerCenterX, yHigh);
      ctx.stroke();
      if (focus === 'C') {
        this.#drawMicroChip(ctx, towerX + towerW + 30, yLow, '−1', p.bandDark);
        this.#drawMicroChip(ctx, towerX + towerW + 30, yHigh, '+1', p.bandDark);
      }
      ctx.restore();
    }

    // Engraved 1–5 graduation ticks along tower.
    ctx.font = '700 8.5px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    for (let n = 1; n <= 5; n++) {
      const ty = L.anchorYAt(n);
      ctx.strokeStyle = p.woodStroke;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(towerX + towerW - 4, ty);
      ctx.lineTo(towerX + towerW + 3, ty);
      ctx.stroke();
      ctx.fillStyle = p.textSecondary;
      ctx.fillText(String(n), towerX + towerW + 6, ty + 3);
    }

    // Solid beveled oak base plate with rubber feet.
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(baseLeft + 10, baseY + baseH - 1, 16, 4);
    ctx.fillRect(baseRight - 26, baseY + baseH - 1, 16, 4);

    const baseGrad = ctx.createLinearGradient(0, baseY, 0, baseY + baseH);
    baseGrad.addColorStop(0, p.woodLight);
    baseGrad.addColorStop(0.5, p.woodMid);
    baseGrad.addColorStop(1, p.woodDark);
    ctx.fillStyle = baseGrad;
    roundRectPath(ctx, baseLeft, baseY, baseW, baseH, 4);
    ctx.fill();
    ctx.strokeStyle = p.woodStroke;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Subtle wood grain line on base.
    ctx.strokeStyle = 'rgba(120, 82, 18, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(baseLeft + 12, baseY + 6);
    ctx.lineTo(baseRight - 14, baseY + 6);
    ctx.moveTo(baseLeft + 26, baseY + 12);
    ctx.lineTo(baseRight - 22, baseY + 12);
    ctx.stroke();

    // Compact stored strain energy mini-meter embedded on base front.
    const frac = clamp(energy / Math.max(0.01, MAX_ENERGY_J), 0, 1);
    const barX = baseLeft + 14;
    const barY = baseY + 5;
    const barW = Math.max(46, Math.round(armPx * 0.42));
    ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
    roundRectPath(ctx, barX, barY, barW, 7, 3);
    ctx.fill();
    if (frac > 0.01) {
      const eGrad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      eGrad.addColorStop(0, p.warning);
      eGrad.addColorStop(1, p.danger);
      ctx.fillStyle = eGrad;
      roundRectPath(ctx, barX, barY, Math.max(5, barW * frac), 7, 3);
      ctx.fill();
    }
  }

  #drawArmAndCup(ctx, L, p, levels, focus, { armHoleOverride = null } = {}) {
    const { cx, cy, armPx, ballR } = L;
    const s = this.settings;
    const angle = this.armAngleDeg;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((180 - angle) * DEG);

    // Tapered rounded throwing arm pointing left (-x) in local coords.
    const armLen = armPx + 10;
    const drawArmShape = () => {
      ctx.beginPath();
      ctx.moveTo(14, -9.5);
      ctx.lineTo(-armLen, -6.5);
      ctx.arc(-armLen, 0, 6.5, -Math.PI / 2, Math.PI / 2, true);
      ctx.lineTo(14, 9.5);
      ctx.arc(14, 0, 9.5, Math.PI / 2, -Math.PI / 2, true);
      ctx.closePath();
    };

    // Soft arm drop shadow.
    ctx.save();
    ctx.translate(2, 4);
    drawArmShape();
    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    ctx.fill();
    ctx.restore();

    // Main wood beam.
    const armGrad = ctx.createLinearGradient(0, -10, 0, 10);
    armGrad.addColorStop(0, p.woodLight);
    armGrad.addColorStop(0.55, p.woodMid);
    armGrad.addColorStop(1, p.woodDark);
    drawArmShape();
    ctx.fillStyle = armGrad;
    ctx.fill();
    ctx.strokeStyle = p.woodStroke;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Brass angle pointer triangle near hub (reads protractor directly!).
    ctx.fillStyle = p.warning;
    ctx.beginPath();
    ctx.moveTo(-L.rCheek + 10, 0);
    ctx.lineTo(-L.rCheek + 18, -4.5);
    ctx.lineTo(-L.rCheek + 18, 4.5);
    ctx.closePath();
    ctx.fill();

    // Highlighted DOE span for arm holes (D).
    if (levels.D) {
      const r1 = -L.holeR(levels.D.low);
      const r2 = -L.holeR(levels.D.high);
      ctx.save();
      ctx.globalAlpha = focus === 'all' || focus === 'D' ? 0.9 : 0.25;
      ctx.strokeStyle = p.cupStroke;
      ctx.lineWidth = 6;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(r1, 0);
      ctx.lineTo(r2, 0);
      ctx.stroke();
      ctx.restore();
    }

    // 5 countersunk numbered mounting holes (1..5).
    ctx.font = '700 8px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    for (let h = 1; h <= 5; h++) {
      const hx = -L.holeR(h);
      ctx.fillStyle = p.cheekFill;
      ctx.strokeStyle = p.woodDark;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(hx, 0, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = p.textSecondary;
      ctx.fillText(String(h), hx, 16);
    }

    // 3D sculpted curved launch cup at active armHole (D).
    const cupHole = armHoleOverride ?? s.armHole;
    const cupX = -L.holeR(cupHole);
    ctx.beginPath();
    ctx.moveTo(cupX - 10, -14);
    ctx.quadraticCurveTo(cupX - 9, -5.5, cupX, -5.5);
    ctx.quadraticCurveTo(cupX + 9, -5.5, cupX + 10, -14);
    ctx.lineTo(cupX + 7.5, -14.5);
    ctx.quadraticCurveTo(cupX + 6, -9, cupX, -9);
    ctx.quadraticCurveTo(cupX - 6, -9, cupX - 7.5, -14.5);
    ctx.closePath();
    ctx.fillStyle = armGrad;
    ctx.fill();
    ctx.strokeStyle = p.woodStroke;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    if (this.ballInCup) {
      this.#drawBall(ctx, cupX, -9 - ballR + 1.5, ballR, p.ballMid, p.ballLight, p.ballStroke);
    }

    ctx.restore();
  }

  #drawBungeeCord(ctx, L, p, levels, focus, { bungeeOverride = null } = {}) {
    const s = this.settings;
    const bungeePos = bungeeOverride ?? s.bungeePosition;
    const anchorX = L.towerCenterX;
    const anchorY = L.anchorYAt(bungeePos);
    const [attachX, attachY] = L.pt(L.armPx * BAND_ATTACH_RATIO, this.armAngleDeg);

    const dx = attachX - anchorX;
    const dy = attachY - anchorY;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const midX = (anchorX + attachX) / 2;
    const midY = (anchorY + attachY) / 2;
    const vib = Math.sin(this.bandPhase) * this.bandVibration * 11;
    const ctrlX = midX + nx * vib;
    const ctrlY = midY + ny * vib;

    // Cord thins slightly as it stretches for tactile physical realism.
    const thickness = clamp(4.8 - (len / L.armPx) * 1.4, 2.2, 4.4);
    ctx.save();
    ctx.globalAlpha = focus === 'all' || focus === 'C' ? 1 : 0.35;

    ctx.strokeStyle = p.bandDark;
    ctx.lineWidth = thickness;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(anchorX + nx * 2.5, anchorY + ny * 2.5);
    ctx.quadraticCurveTo(ctrlX + nx * 2.5, ctrlY + ny * 2.5, attachX + nx * 2.5, attachY + ny * 2.5);
    ctx.stroke();

    ctx.strokeStyle = p.bandStroke;
    ctx.lineWidth = Math.max(1.8, thickness - 0.6);
    ctx.beginPath();
    ctx.moveTo(anchorX - nx * 2.5, anchorY - ny * 2.5);
    ctx.quadraticCurveTo(ctrlX - nx * 2.5, ctrlY - ny * 2.5, attachX - nx * 2.5, attachY - ny * 2.5);
    ctx.stroke();

    // Brushed steel hook ring on arm.
    ctx.fillStyle = p.cheekFill;
    ctx.strokeStyle = p.bandDark;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(attachX, attachY, 4.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // 3D brushed-steel anchor knob on tower (C handle).
    this.#drawMetalKnob(ctx, anchorX, anchorY, 6.2, p, p.bandDark);
    ctx.restore();
  }

  #drawPinsAndPivot(ctx, L, p, levels, effStop, focus, { stopAngleOverride = null } = {}) {
    const s = this.settings;
    const stopAng = stopAngleOverride ?? s.stopAngle;
    // Dashed stop line (B).
    const [bX, bY] = L.pt(L.rStop, stopAng);
    ctx.save();
    ctx.strokeStyle = p.warning;
    ctx.lineWidth = 1.6;
    ctx.globalAlpha = focus === 'all' || focus === 'B' ? 0.72 : 0.22;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(L.cx, L.cy);
    ctx.lineTo(bX, bY);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // Impact shock ring when arm slams the stop!
    if (this.stopImpactFlash > 0.01) {
      const [eX, eY] = L.pt(L.rPin, effStop);
      ctx.save();
      ctx.strokeStyle = p.warning;
      ctx.globalAlpha = this.stopImpactFlash * 0.75;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(eX, eY, 8 + (1 - this.stopImpactFlash) * 24, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Steel stop bumper rod (B).
    this.#drawMetalKnob(ctx, bX, bY, 6.8, p, p.warning);

    // Ruby pin elevation indicator (E).
    const [eX, eY] = L.pt(L.rPin, effStop);
    ctx.save();
    ctx.strokeStyle = p.danger;
    ctx.lineWidth = 1.8;
    ctx.globalAlpha = focus === 'all' || focus === 'E' ? 0.85 : 0.25;
    ctx.beginPath();
    ctx.moveTo(L.cx, L.cy);
    ctx.lineTo(eX, eY);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = p.danger;
    ctx.strokeStyle = p.metalLight;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(eX, eY, 5.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Layered brushed-steel central pivot hub bolt.
    this.#drawMetalKnob(ctx, L.cx, L.cy, 10.5, p, p.metalStroke);
    ctx.fillStyle = p.metalDark;
    ctx.beginPath();
    ctx.arc(L.cx, L.cy, 3.6, 0, Math.PI * 2);
    ctx.fill();
  }

  #drawHandlesAndBadge(ctx, L, p, levels, focus) {
    const handles = this.#getHandles(L);
    const activeColors = {
      A: p.accent,
      B: p.warning,
      C: p.bandStroke,
      D: p.cupStroke,
      E: p.danger
    };

    for (const id of ['A', 'B', 'C', 'D', 'E']) {
      const h = handles[id];
      const isHot = this.dragging === id || this.hovered === id || focus === id;
      if (!isHot && focus !== 'all') continue;
      ctx.save();
      ctx.strokeStyle = activeColors[id];
      ctx.lineWidth = isHot ? 2.2 : 1.3;
      ctx.globalAlpha = isHot ? 0.92 : 0.45;
      if (isHot) {
        ctx.beginPath();
        ctx.arc(h.x, h.y, 13 + Math.sin(this.pulsePhase) * 2, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.setLineDash([2.5, 2.5]);
        ctx.beginPath();
        ctx.arc(h.x, h.y, 10, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    // Floating compact readout badge for hovered / dragged / focused factor.
    const activeId = this.dragging || this.hovered || (FACTOR_META[focus] ? focus : null);
    if (activeId && FACTOR_META[activeId]) {
      const meta = FACTOR_META[activeId];
      const h = handles[activeId];
      const val = this.settings[meta.key];
      const f = levels[activeId];
      const coded = f ? (val - (f.low + f.high) / 2) / ((f.high - f.low) / 2) : null;
      const line1 = `${meta.label}: ${fmtNum(val, 2)}${meta.unit}`;
      const line2 = coded !== null
        ? `Coded ${coded >= 0 ? '+' : ''}${fmtNum(coded, 2)}  ·  DOE ${fmtNum(f.low, 1)}–${fmtNum(f.high, 1)}${meta.unit}`
        : 'Drag to adjust';

      ctx.font = '700 10.5px Inter, system-ui, sans-serif';
      const w = Math.max(128, ctx.measureText(line2).width + 18);
      const bx = clamp(h.x - w / 2, 12, L.W - w - 220);
      const by = clamp(h.y - 52, 12, L.groundY - 48);

      ctx.fillStyle = p.badgeBg;
      ctx.strokeStyle = activeColors[activeId];
      ctx.lineWidth = 1.5;
      roundRectPath(ctx, bx, by, w, 34, 6);
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.font = '700 10.5px Inter, system-ui, sans-serif';
      ctx.fillStyle = p.textPrimary;
      ctx.fillText(line1, bx + 9, by + 13.5);
      ctx.font = '500 9.2px Inter, system-ui, sans-serif';
      ctx.fillStyle = p.textSecondary;
      ctx.fillText(line2, bx + 9, by + 27);
    }
  }

  #drawFlightAndLoupe(ctx, L, p) {
    const strobeFracs = [0.16, 0.34, 0.52, 0.70, 0.86];

    // Active flying or bouncing ball.
    if (this.activeFlight) {
      const af = this.activeFlight;
      const proj = this.#projectTrajectory(L, af.launch, af.distance, 48, af.armHole);
      const endIdx = Math.max(1, Math.floor(af.progress * (proj.pts.length - 1)));
      ctx.strokeStyle = af.color;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      for (let i = 0; i <= endIdx; i++) {
        const pt = proj.pts[i];
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.stroke();

      // Stroboscopic flight snapshots along elapsed portion of arc.
      for (const f of strobeFracs) {
        if (af.progress >= f) {
          const sp = proj.atProgress(f);
          ctx.save();
          ctx.globalAlpha = 0.25 + f * 0.2;
          ctx.fillStyle = af.color;
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, L.ballR * 0.58, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }

      // Peak apex height marker once past apex.
      if (af.progress > 0.5) {
        let apexPt = proj.pts[0];
        for (const pt of proj.pts) if (pt.y < apexPt.y) apexPt = pt;
        const apexM = apexHeight(af.launch);
        ctx.save();
        ctx.fillStyle = p.badgeBg;
        ctx.strokeStyle = af.color;
        ctx.lineWidth = 1;
        const ax = clamp(apexPt.x, L.cx + 50, L.W - 250);
        const ay = Math.max(46, apexPt.y - 22);
        roundRectPath(ctx, ax - 32, ay, 64, 16, 4);
        ctx.fill();
        ctx.stroke();
        ctx.font = '700 8.5px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = p.textPrimary;
        ctx.fillText(`hₘₐₓ ${apexM.toFixed(1)} m`, ax, ay + 11);
        ctx.restore();
      }

      // Expanding landing impact ripple on the yellow tape.
      if (this.impactRipple > 0.01) {
        ctx.save();
        ctx.strokeStyle = af.color;
        ctx.globalAlpha = this.impactRipple * 0.8;
        ctx.lineWidth = 2.2;
        const r = 8 + (1 - this.impactRipple) * 28;
        ctx.beginPath();
        ctx.ellipse(proj.landSX, L.groundY + 1, r, r * 0.28, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      const pos = af.landed
        ? { x: proj.landSX + af.bounceXOffset, y: L.groundY - L.ballR - af.bounceOffset }
        : proj.atProgress(af.progress);

      // Dynamic ground shadow directly below flying ball.
      const heightRatio = clamp((L.groundY - pos.y) / 220, 0, 1);
      ctx.fillStyle = p.shadow;
      ctx.beginPath();
      ctx.ellipse(pos.x, L.groundY + 2, L.ballR * (1 - heightRatio * 0.45), 3, 0, 0, Math.PI * 2);
      ctx.fill();

      this.#drawBall(ctx, pos.x, pos.y, L.ballR, p.ballMid, p.ballLight, af.color);
    }

    // Resting landed shot + strobe ghosts + apex + 10x Magnified Tape-Measure Reading Loupe!
    if (this.lastShot && !this.lastShot.dud && !this.burstShots.length && !this.comparisonShots.length) {
      const landX = L.xFromMeters(this.lastShot.distance);
      if (!this.activeFlight) {
        const proj = this.#projectTrajectory(L, this.lastShot.launch, this.lastShot.distance, 44, this.lastShot.armHole);
        ctx.strokeStyle = p.success;
        ctx.lineWidth = 2;
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        proj.pts.forEach((pt, idx) => (idx === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)));
        ctx.stroke();
        for (const f of strobeFracs) {
          const sp = proj.atProgress(f);
          ctx.globalAlpha = 0.26;
          ctx.fillStyle = p.success;
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, L.ballR * 0.54, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
        this.#drawBall(ctx, landX, L.groundY - L.ballR, L.ballR, p.ballMid, p.ballLight, p.success);
      }
      this.#drawReadingLoupe(ctx, L, p, this.lastShot.distance, landX);
    }
  }

  #drawReleaseVelocityCue(ctx, L, p) {
    if (!this.releaseCue || this.releaseCue.alpha <= 0.02) return;
    const rc = this.releaseCue;
    const cupR = L.holeR(rc.armHole ?? this.settings.armHole);
    const [sx, sy] = L.pt(cupR, rc.effStop);
    const rad = rc.launchAngleDeg * DEG;
    const len = clamp(rc.releaseVelocity * 3.8, 38, 66);
    const ex = sx + Math.cos(rad) * len;
    const ey = sy - Math.sin(rad) * len;

    ctx.save();
    ctx.globalAlpha = rc.alpha;
    ctx.strokeStyle = p.accentStrong;
    ctx.fillStyle = p.accentStrong;
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(ex, ey);
    ctx.stroke();

    const head = 8;
    const ang = Math.atan2(ey - sy, ex - sx);
    ctx.beginPath();
    ctx.moveTo(ex, ey);
    ctx.lineTo(ex - head * Math.cos(ang - 0.45), ey - head * Math.sin(ang - 0.45));
    ctx.lineTo(ex - head * Math.cos(ang + 0.45), ey - head * Math.sin(ang + 0.45));
    ctx.closePath();
    ctx.fill();

    const lx = clamp(ex + 6, 12, L.W - 245);
    const ly = clamp(ey - 12, 48, L.groundY - 26);
    const txt = `v₀ ${rc.releaseVelocity.toFixed(1)} m/s @ ${rc.launchAngleDeg.toFixed(1)}°`;
    ctx.font = '700 9.2px Inter, system-ui, sans-serif';
    const tw = ctx.measureText(txt).width + 12;
    ctx.fillStyle = p.badgeBg;
    ctx.strokeStyle = p.accentStrong;
    ctx.lineWidth = 1.1;
    roundRectPath(ctx, lx, ly, tw, 17, 4);
    ctx.fill();
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = p.textPrimary;
    ctx.fillText(txt, lx + 6, ly + 11.5);
    ctx.restore();
  }

  #drawReadingLoupe(ctx, L, p, distM, landX) {
    const lw = 216;
    const lh = 94;
    const lx = L.W - lw - 14;
    const ly = 72;

    // Leader line from loupe bottom to landed ball.
    ctx.save();
    ctx.strokeStyle = p.success;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 3]);
    ctx.globalAlpha = 0.65;
    ctx.beginPath();
    ctx.moveTo(lx + lw * 0.5, ly + lh);
    ctx.lineTo(clamp(landX, L.cx + 10, L.tapeEndX), L.groundY - L.ballR - 4);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    // Loupe card body.
    ctx.fillStyle = p.badgeBg;
    ctx.strokeStyle = p.success;
    ctx.lineWidth = 1.6;
    roundRectPath(ctx, lx, ly, lw, lh, 9);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.font = '700 9.5px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.textSecondary;
    ctx.fillText('10× TAPE LOUPE', lx + 11, ly + 16);
    ctx.textAlign = 'right';
    ctx.font = '800 13px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.successText;
    ctx.fillText(`Y = ${distM.toFixed(2)} m`, lx + lw - 11, ly + 17);

    // Magnified yellow tape slice centered on distM (±0.35 m).
    const tx = lx + 12;
    const ty = ly + 50;
    const tw = lw - 24;
    const th = 28;
    const halfWindowM = 0.35;
    const innerPxPerM = tw / (halfWindowM * 2);

    ctx.save();
    roundRectPath(ctx, tx, ty, tw, th, 4);
    ctx.clip();
    const grad = ctx.createLinearGradient(0, ty, 0, ty + th);
    grad.addColorStop(0, '#fde047');
    grad.addColorStop(1, '#eab308');
    ctx.fillStyle = grad;
    ctx.fillRect(tx, ty, tw, th);

    const startTick = Math.floor((distM - halfWindowM) / 0.05);
    const endTick = Math.ceil((distM + halfWindowM) / 0.05);
    ctx.textAlign = 'center';
    ctx.font = '700 8.5px Inter, system-ui, sans-serif';
    for (let i = startTick; i <= endTick; i++) {
      const m = i * 0.05;
      const px = tx + tw / 2 + (m - distM) * innerPxPerM;
      const isTenth = i % 2 === 0;
      const isHalf = i % 10 === 0;
      const hTick = isHalf ? 12 : isTenth ? 9 : 5;
      ctx.strokeStyle = p.tapeInk;
      ctx.lineWidth = isHalf ? 1.5 : isTenth ? 1.1 : 0.7;
      ctx.beginPath();
      ctx.moveTo(px, ty);
      ctx.lineTo(px, ty + hTick);
      ctx.stroke();
      if (isTenth && px > tx + 11 && px < tx + tw - 11) {
        ctx.fillStyle = p.tapeInk;
        ctx.fillText(m.toFixed(1), px, ty + 23);
      }
    }
    ctx.restore();

    ctx.strokeStyle = p.tapeStroke;
    ctx.lineWidth = 1;
    roundRectPath(ctx, tx, ty, tw, th, 4);
    ctx.stroke();

    // Magnified hairline + resting ball directly on the exact reading tick!
    const centerX = tx + tw / 2;
    this.#drawBall(ctx, centerX, ty - 7, 7, p.ballMid, p.ballLight, p.success);
    ctx.strokeStyle = p.danger;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(centerX, ty - 1);
    ctx.lineTo(centerX, ty + th + 2);
    ctx.stroke();
  }

  #drawTelemetryHud(ctx, L, p, nominal, sigma) {
    const w = 216;
    const h = 48;
    const x = L.W - w - 14;
    const y = 12;

    ctx.fillStyle = p.badgeBg;
    ctx.strokeStyle = nominal.valid ? p.badgeBorder : p.danger;
    ctx.lineWidth = 1.2;
    roundRectPath(ctx, x, y, w, h, 8);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'left';
    if (!nominal.valid) {
      ctx.font = '700 10.5px Inter, system-ui, sans-serif';
      ctx.fillStyle = p.dangerText;
      ctx.fillText('No launch (dud)', x + 11, y + 19);
      ctx.font = '500 9.2px Inter, system-ui, sans-serif';
      ctx.fillStyle = p.textSecondary;
      ctx.fillText(nominal.reason || 'Pull-back must clear stop + pin', x + 11, y + 35);
      return;
    }

    ctx.font = '700 12px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.textPrimary;
    ctx.fillText(`Ŷ = ${nominal.distance.toFixed(2)} m`, x + 11, y + 20);
    ctx.textAlign = 'right';
    ctx.font = '700 11px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.successText;
    ctx.fillText(`σ = ±${sigma.toFixed(2)} m`, x + w - 11, y + 20);

    ctx.textAlign = 'left';
    ctx.font = '500 9.3px Inter, system-ui, sans-serif';
    ctx.fillStyle = p.textSecondary;
    ctx.fillText(
      `v₀ ${nominal.releaseVelocity.toFixed(1)} m/s · θ ${nominal.launchAngleDeg.toFixed(1)}° · Noise ${fmtNum(this.getNoiseScale(), 2)}x`,
      x + 11, y + 37
    );
  }

  #drawPhysicsPhasePill(ctx, L, p) {
    if (!this.shotPhase) return;
    if (L.W < 640) return;
    const stages = [
      { id: 'load', label: '1. Load (A,C)' },
      { id: 'swing', label: '2. Swing (D)' },
      { id: 'release', label: '3. Release (B,E)' },
      { id: 'land', label: '4. Flight & Land (Y)' }
    ];
    const activeId = this.shotPhase === 'flight' ? 'land' : this.shotPhase;
    const px = 12;
    const py = 12;
    const ph = 26;
    ctx.save();
    ctx.font = '700 9.2px Inter, system-ui, sans-serif';
    const gap = 14;
    const widths = stages.map(st => ctx.measureText(st.label).width + 14);
    const totalW = widths.reduce((a, b) => a + b, 0) + gap * (stages.length - 1) + 12;

    ctx.fillStyle = p.badgeBg;
    ctx.strokeStyle = p.badgeBorder;
    ctx.lineWidth = 1.1;
    roundRectPath(ctx, px, py, totalW, ph, 999);
    ctx.fill();
    ctx.stroke();

    let curX = px + 6;
    stages.forEach((st, i) => {
      const w = widths[i];
      const active = st.id === activeId;
      if (active) {
        ctx.fillStyle = st.id === 'land' ? p.success : p.accent;
        roundRectPath(ctx, curX, py + 4, w, ph - 8, 999);
        ctx.fill();
      }
      ctx.textAlign = 'center';
      ctx.fillStyle = active ? '#ffffff' : p.textSecondary;
      ctx.fillText(st.label, curX + w / 2, py + 16.5);
      curX += w;
      if (i < stages.length - 1) {
        ctx.fillStyle = p.textSecondary;
        ctx.fillText('→', curX + gap / 2, py + 16.5);
        curX += gap;
      }
    });
    ctx.restore();
  }

  #drawMicroChip(ctx, x, y, text, color) {
    ctx.fillStyle = color;
    roundRectPath(ctx, x - 12, y - 7, 24, 14, 3);
    ctx.fill();
    ctx.font = '800 8.5px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, x, y + 3);
  }

  #drawMetalKnob(ctx, x, y, r, p, rimColor) {
    const g = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, r * 0.1, x, y, r);
    g.addColorStop(0, p.metalLight);
    g.addColorStop(1, p.metalDark);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = rimColor;
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  #drawBall(ctx, x, y, r, midColor, lightColor, rimColor = midColor) {
    const g = ctx.createRadialGradient(x - r * 0.32, y - r * 0.32, r * 0.08, x, y, r);
    g.addColorStop(0, lightColor);
    g.addColorStop(0.62, midColor);
    g.addColorStop(1, rimColor);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = rimColor;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}
