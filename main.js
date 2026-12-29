import './style.css';
import { calculateLaunch, simulateShot, predictSigma, makeRng, trajectoryAt, apexHeight } from './physics.js';
import { CatapultRenderer } from './animation.js';
import { CatapultStudio } from './studio.js';
import { FACTOR_BOUNDS, NOISE_PRESETS, DEFAULT_NOISE_SCALE, clamp } from './constants.js';
import {
  fullFactorial2, fractionalFactorial2, plackettBurman, boxBehnken,
  withCentrePoints, randomiseRunOrder, encode, decode
} from './doe/designs.js';
import { FACTORS, RSM_FACTORS, settingsFor } from './doe/catapult-doe.js';
import {
  CODING_WINDOWS,
  summarizeByConfig,
  analyzeCollectedShots,
  optimizeMultipleTargets,
  runConfirmationBatch,
  inspectTabularText,
  buildConfigsFromTable
} from './doe/browser-analysis.js';

const RUN_COLORS = [
  '#ef4444', '#38bdf8', '#10b981', '#f59e0b',
  '#a855f7', '#ec4899', '#14b8a6', '#f97316'
];

/** Wall-clock length of the arm swing, before release. */
const SWING_MS = 450;
/** Real seconds of flight are stretched by this factor so the arc is watchable. */
const FLIGHT_TIME_SCALE = 1.6;
/** Beyond this many shots in one batch, only the first replicate is animated. */
const MAX_ANIMATED_SHOTS = 24;

let renderer;
let studio;
let configSeq = 0;
let batchSeq = 0;
/** Active step in the 5-step workflow (1..5). */
let activeStep = 1;
/** When true, opening one step automatically collapses the others. */
let autoCollapse = true;
/** Tracks whether Step 3 was explicitly cleared by the user. */
let analysisCleared = false;
/**
 * The finished batch currently shown in the arena, or null for the idle
 * preview. Held so a resize can repaint the same scene instead of wiping it.
 */
let arenaBatch = null;
/** Cancellation handle for any in-flight animation loop. */
let cancelActiveAnimation = null;
/** Every shot recorded since the last Step 2 Clear - this is the export set. */
let collectedShots = [];
/** Metadata for the last loaded standard design, used to show alias structure. */
let loadedDesignMeta = null;
let loadedDesignLabel = null;
/** Snapshot of design metadata for the shots currently collected in Step 2. */
let executedDesignMeta = null;
/** Step 4 multi-target optimisation rows: one entry per table row. */
let optRows = [{ target: 10, result: null }];
/** Step 5 multi-target confirmation rows: one entry per table row. */
let confirmRows = [];
/** Draw source for shot noise; seeded on demand so a class can share a data set. */
let rng = Math.random;
let activeSeed = null;

const cloneCodingWindow = key => (
  (CODING_WINDOWS[key] ?? CODING_WINDOWS.screening).factors.map(f => ({ ...f }))
);
/** Step 1 display mode: 'actual' (uncoded) or 'coded' (-1 / +1). */
let step1Mode = 'actual';
/** Selected DOE coding window key ('screening' | 'rsm' | 'full' | 'custom'). */
let codingWindowKey = 'screening';
/** Editable DOE Low (-1) / High (+1) factor definitions (always A-E). */
let codingLevels = cloneCodingWindow('screening');
/** Active highlight in Step 1's interactive Catapult Studio ('all'|'A'|'B'|'C'|'D'|'E'|'Y'). */
let highlightedItem = 'all';
/** Active Column Mapper state while importing or pasting tabular data. */
let mapperState = null;

function formatCompactNum(val, decimals = 4) {
  if (!Number.isFinite(val)) return '—';
  const f = 10 ** decimals;
  const r = Math.round(val * f) / f;
  return String(Object.is(r, -0) ? 0 : r);
}

function escHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function fmtP(p) {
  if (!Number.isFinite(p)) return '—';
  if (p < 1e-4) return p.toExponential(1);
  return p.toFixed(4);
}

function cap(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

const VALID_THEMES = ['dark', 'light', 'schneider'];

/** Applies an in-memory color theme without using browser storage. */
function applyTheme(theme) {
  const selected = VALID_THEMES.includes(theme) ? theme : 'dark';
  document.documentElement.dataset.theme = selected;
  document.querySelectorAll('.theme-btn[data-theme-value]').forEach(btn => {
    const active = btn.dataset.themeValue === selected;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  if (renderer) redrawArena();
  if (studio) studio.draw();
}

document.addEventListener('DOMContentLoaded', () => {
  renderer = new CatapultRenderer('sim-canvas');
  populateNoiseOptions();
  updateNoiseVisualState();
  syncConfirmNoisePill();

  // Theme switcher (Dark / Light / Schneider — in-memory only, zero browser storage).
  document.querySelectorAll('.theme-btn').forEach(btn => {
    btn.addEventListener('click', () => applyTheme(btn.dataset.themeValue));
  });
  applyTheme('dark');

  // Guide toggle (collapsed by default so the 5-step bar sits above the fold).
  const guideToggle = document.getElementById('guide-toggle-btn');
  const guideSection = document.getElementById('guide-section');
  guideToggle?.addEventListener('click', () => {
    const isHidden = guideSection.classList.toggle('hidden');
    guideToggle.textContent = isHidden ? 'Show DOE & User Guide' : 'Hide DOE & User Guide';
    guideToggle.setAttribute('aria-expanded', String(!isHidden));
  });

  // Top workflow bar & accordion headers.
  document.querySelectorAll('.step-pill').forEach(pill => {
    pill.addEventListener('click', () => openStep(Number(pill.dataset.step), { scroll: true }));
  });
  document.querySelectorAll('.btn-next-step[data-next]').forEach(btn => {
    btn.addEventListener('click', () => openStep(Number(btn.dataset.next), { scroll: true }));
  });
  document.querySelectorAll('.step-card .step-header').forEach(header => {
    const stepNum = Number(header.closest('.step-card').dataset.step);
    header.addEventListener('click', e => {
      if (e.target.closest('button, input, select, label')) return;
      toggleStepHeader(stepNum);
    });
    header.addEventListener('keydown', e => {
      if (e.target !== header) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleStepHeader(stepNum);
      }
    });
  });

  document.getElementById('auto-collapse-input')?.addEventListener('change', e => {
    autoCollapse = Boolean(e.target.checked);
    if (autoCollapse) {
      document.querySelectorAll('.step-card').forEach(card => {
        const isCurrent = Number(card.dataset.step) === activeStep;
        card.classList.toggle('collapsed', !isCurrent);
      });
      syncStepControls();
      if (activeStep === 2) {
        renderer.syncBackingStore();
        redrawArena();
      }
    }
  });
  document.getElementById('expand-all-btn')?.addEventListener('click', expandAllSteps);
  document.getElementById('collapse-all-btn')?.addEventListener('click', collapseAllSteps);
  document.getElementById('clean-slate-btn')?.addEventListener('click', cleanSlate);

  // Per-step Expand/Collapse buttons.
  for (let n = 1; n <= 5; n++) {
    document.getElementById(`toggle-step-${n}-btn`)?.addEventListener('click', e => {
      e.stopPropagation();
      toggleStepHeader(n);
    });
  }

  // Per-step Clear buttons (clear data/results only, never remove the step).
  document.getElementById('clear-step-1-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep1(); });
  document.getElementById('clear-step-2-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep2(); });
  document.getElementById('clear-step-3-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep3(); });
  document.getElementById('clear-step-4-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep4(); });
  document.getElementById('clear-step-5-btn')?.addEventListener('click', e => { e.stopPropagation(); clearStep5(); });

  // Step 1: Design (mode toggle, X/Y diagram, editable DOE levels, grid, Column Mapper).
  document.getElementById('mode-actual-btn')?.addEventListener('click', () => setStep1Mode('actual'));
  document.getElementById('mode-coded-btn')?.addEventListener('click', () => setStep1Mode('coded'));
  document.getElementById('toggle-factors-panel-btn')?.addEventListener('click', toggleFactorsPanel);
  document.getElementById('coding-window-select')?.addEventListener('change', e => {
    if (e.target.value === 'custom') codingWindowKey = 'custom';
    else setCodingWindow(e.target.value);
  });
  document.querySelectorAll('.hl-pill[data-hl-btn]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.hlBtn;
      setHighlightedItem(id, { animate: id !== 'all' });
    });
  });
  document.getElementById('hl-prev-btn')?.addEventListener('click', () => stepHighlight(-1, { animate: true }));
  document.getElementById('hl-next-btn')?.addEventListener('click', () => stepHighlight(1, { animate: true }));
  document.getElementById('studio-tour-btn')?.addEventListener('click', () => studio?.toggleTour());
  document.getElementById('studio-slowmo-btn')?.addEventListener('click', () => {
    if (!studio) return;
    syncSlowMoButton(studio.setSlowMo(!studio.slowMo));
  });
  document.getElementById('studio-fire-btn')?.addEventListener('click', () => studio?.fireTestShot({ stochastic: true }));
  document.getElementById('studio-add-row-btn')?.addEventListener('click', addStudioSettingsToDesign);
  document.getElementById('coding-levels-tbody')?.addEventListener('input', handleLevelInputChange);
  document.getElementById('coding-levels-tbody')?.addEventListener('click', e => {
    const animBtn = e.target.closest('.btn-anim-factor');
    if (animBtn?.dataset.factorLetter) {
      setHighlightedItem(animBtn.dataset.factorLetter, { animate: true });
    }
  });
  document.getElementById('coding-levels-tbody')?.addEventListener('mouseover', e => {
    const tr = e.target.closest('tr[data-factor-letter]');
    if (tr && !studio?.tourActive && !studio?.activeAnimKind) {
      setHighlightedItem(tr.dataset.factorLetter, { animate: false });
    }
  });
  document.getElementById('coding-levels-tbody')?.addEventListener('focusin', e => {
    const tr = e.target.closest('tr[data-factor-letter]');
    if (tr && !studio?.tourActive && !studio?.activeAnimKind) {
      setHighlightedItem(tr.dataset.factorLetter, { animate: false });
    }
  });

  document.getElementById('add-row-btn').addEventListener('click', () => {
    loadedDesignMeta = null;
    loadedDesignLabel = null;
    addConfigRow();
    updateStepSummaries();
  });
  document.getElementById('set-runs-btn')?.addEventListener('click', () => {
    setRunCount(document.getElementById('run-count-input')?.value);
  });
  document.getElementById('run-count-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      setRunCount(e.target.value);
    }
  });
  document.getElementById('import-csv-btn')?.addEventListener('click', () => {
    document.getElementById('import-csv-input')?.click();
  });
  document.getElementById('import-csv-input')?.addEventListener('change', handleCsvFileImport);
  document.getElementById('paste-table-btn')?.addEventListener('click', () => {
    const panel = document.getElementById('import-mapper-panel');
    if (!panel) return;
    const isHidden = panel.classList.toggle('hidden');
    if (!isHidden) {
      document.getElementById('paste-textarea')?.focus();
      if (document.getElementById('paste-textarea')?.value.trim()) {
        refreshMapperFromText(document.getElementById('paste-textarea').value, 'pasted table');
      }
    }
  });
  document.getElementById('mapper-close-btn')?.addEventListener('click', closeImportMapper);
  document.getElementById('mapper-cancel-btn')?.addEventListener('click', closeImportMapper);
  document.getElementById('paste-textarea')?.addEventListener('input', e => {
    refreshMapperFromText(e.target.value, 'pasted table');
  });
  document.getElementById('mapper-scale-actual')?.addEventListener('click', () => setMapperScale('actual'));
  document.getElementById('mapper-scale-coded')?.addEventListener('click', () => setMapperScale('coded'));
  document.getElementById('mapper-window-select')?.addEventListener('change', e => {
    if (!mapperState) return;
    mapperState.windowKey = e.target.value;
    renderImportMapper();
  });
  document.getElementById('mapper-header-check')?.addEventListener('change', e => {
    if (!mapperState) return;
    mapperState.hasHeader = Boolean(e.target.checked);
    renderImportMapper();
  });
  document.getElementById('mapper-collapse-check')?.addEventListener('change', e => {
    if (!mapperState) return;
    mapperState.collapseReplicates = Boolean(e.target.checked);
    renderImportMapper();
  });
  document.getElementById('mapper-preview-table')?.addEventListener('change', handleMapperRoleChange);
  document.getElementById('mapper-replace-btn')?.addEventListener('click', () => commitImportMapper('replace'));
  document.getElementById('mapper-append-btn')?.addEventListener('click', () => commitImportMapper('append'));

  document.getElementById('load-design-btn')?.addEventListener('click', loadSelectedDesign);
  document.getElementById('randomise-rows-btn')?.addEventListener('click', randomiseConfigTable);
  document.getElementById('config-tbody').addEventListener('click', e => {
    if (e.target.closest('.btn-delete-row')) {
      e.target.closest('tr').remove();
      loadedDesignMeta = null;
      loadedDesignLabel = null;
      renumberConfigRows();
      showPreview();
      updateStepSummaries();
    }
  });
  document.getElementById('config-tbody').addEventListener('input', () => {
    loadedDesignMeta = null;
    loadedDesignLabel = null;
    updateCellTooltips();
    showPreview();
    updateStepSummaries();
  });
  document.getElementById('config-tbody').addEventListener('focusin', e => {
    const inp = e.target.closest('input.grid-input');
    if (!inp) return;
    if (inp.dataset.factorLetter) setHighlightedItem(inp.dataset.factorLetter, { animate: false });
    const tr = inp.closest('tr');
    if (tr && studio && !studio.tourActive && !studio.activeAnimKind) {
      const vals = readRowInputs(tr);
      if (vals.every(Number.isFinite)) {
        const actual = step1Mode === 'coded'
          ? decode(vals, codingLevels)
          : Object.fromEntries(codingLevels.map((f, i) => [f.key, vals[i]]));
        studio.setSettings(actual, { source: 'grid' });
      }
    }
  });
  document.getElementById('config-tbody').addEventListener('keydown', handleGridKeydown);
  document.addEventListener('paste', handleGlobalStep1Paste);

  // Step 2: Execute.
  document.getElementById('launch-btn').addEventListener('click', runBatch);
  document.getElementById('export-csv-btn')?.addEventListener('click', exportResultsToCSV);
  document.getElementById('copy-results-btn')?.addEventListener('click', copyResultsToClipboard);
  document.getElementById('copy-summary-btn')?.addEventListener('click', copySummaryToClipboard);
  document.getElementById('noise-slider')?.addEventListener('input', e => {
    setNoiseScale(Number(e.target.value), { source: 'slider' });
  });
  document.getElementById('noise-scale-input')?.addEventListener('input', e => {
    const val = Number(e.target.value);
    if (e.target.value !== '' && Number.isFinite(val) && val >= 0 && val <= 5) {
      setNoiseScale(val, { source: 'input' });
    }
  });
  document.getElementById('noise-scale-input')?.addEventListener('change', e => {
    setNoiseScale(e.target.value === '' ? DEFAULT_NOISE_SCALE : Number(e.target.value), { source: 'change' });
  });
  document.getElementById('noise-select')?.addEventListener('change', e => {
    if (e.target.value !== 'custom') setNoiseScale(Number(e.target.value), { source: 'select' });
  });
  document.getElementById('target-input')?.addEventListener('input', () => {
    redrawArena();
    refreshSummary();
  });
  document.getElementById('tab-raw-btn')?.addEventListener('click', () => setResultsTab('raw'));
  document.getElementById('tab-summary-btn')?.addEventListener('click', () => setResultsTab('summary'));

  // Step 3: Analyse.
  document.getElementById('analysis-response-select')?.addEventListener('change', () => {
    analysisCleared = false;
    refreshAnalysis();
    updateStepSummaries();
  });
  document.getElementById('analysis-model-select')?.addEventListener('change', () => {
    analysisCleared = false;
    refreshAnalysis();
    updateStepSummaries();
  });
  document.getElementById('run-analysis-btn')?.addEventListener('click', () => {
    analysisCleared = false;
    refreshAnalysis();
    updateStepSummaries();
  });

  // Step 4: Multi-target Optimise.
  document.getElementById('opt-add-target-btn')?.addEventListener('click', addOptTargetsFromInput);
  document.getElementById('opt-add-target-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addOptTargetsFromInput();
    }
  });
  document.getElementById('opt-strategy-select')?.addEventListener('change', () => {
    if (optRows.some(r => r.result)) runMultiTargetOptimiser();
  });
  document.getElementById('opt-run-all-btn')?.addEventListener('click', runMultiTargetOptimiser);
  document.getElementById('opt-send-confirm-btn')?.addEventListener('click', sendOptimisedToConfirm);
  document.getElementById('opt-tbody')?.addEventListener('input', handleOptTableInput);
  document.getElementById('opt-tbody')?.addEventListener('click', handleOptTableClick);

  // Step 5: Multi-target Confirm.
  document.getElementById('confirm-add-row-btn')?.addEventListener('click', addManualConfirmRow);
  document.getElementById('confirm-run-btn')?.addEventListener('click', runConfirmationsUI);
  document.getElementById('confirm-copy-btn')?.addEventListener('click', copyConfirmationsToClipboard);
  document.getElementById('confirm-export-btn')?.addEventListener('click', exportConfirmationsToCSV);
  document.getElementById('confirm-tbody')?.addEventListener('input', handleConfirmTableInput);
  document.getElementById('confirm-tbody')?.addEventListener('click', handleConfirmTableClick);

  // Keep both arenas crisp through resizes without discarding the last batch.
  window.addEventListener('resize', () => {
    const step1Visible = !document.getElementById('step-1')?.classList.contains('collapsed')
      && !document.getElementById('factors-diagram-panel')?.classList.contains('hidden');
    if (step1Visible) {
      studio?.syncBackingStore();
    }
    if (!document.getElementById('step-2')?.classList.contains('collapsed')) {
      renderer.syncBackingStore();
      redrawArena();
    }
  });

  // Initialize Step 1 interactive & animated Catapult Studio + editable DOE levels.
  renderCodingLevelsTable();
  updateConfigTableHeaders();
  studio = new CatapultStudio('studio-canvas', {
    getCodingLevels: () => codingLevels,
    getNoiseScale: () => selectedNoiseScale(),
    onHighlightChange: id => syncHighlightUI(id),
    onSettingsChange: (s, info) => renderStudioTelemetry(s, info),
    onTourStateChange: running => syncTourButton(running)
  });
  setHighlightedItem('all', { animate: false });

  // Three starting configurations spanning the factor space.
  addConfigRow(180, 100, 3, 3, 2);
  addConfigRow(150, 110, 2, 2, 1);
  addConfigRow(120, 95, 1, 1, 3);
  setNoiseScale(DEFAULT_NOISE_SCALE);
  syncRunCountInput();
  renderOptTable();
  renderConfirmTable();
  updateResultsCount();
  updateStepSummaries();
  openStep(1, { scroll: false });
  studio?.scheduleWelcomeShot(480);
});

/* ----------------------------------------------------- 5-step workflow nav */

function syncStepControls() {
  document.querySelectorAll('.step-card').forEach(card => {
    const n = Number(card.dataset.step);
    const isOpen = !card.classList.contains('collapsed');
    card.querySelector('.step-header')?.setAttribute('aria-expanded', String(isOpen));
    const btn = document.getElementById(`toggle-step-${n}-btn`);
    if (btn) {
      btn.textContent = isOpen ? 'Collapse' : 'Expand';
      btn.setAttribute('aria-expanded', String(isOpen));
    }
  });
}

function toggleStepHeader(stepNum) {
  const card = document.getElementById(`step-${stepNum}`);
  if (!card) return;
  const isCollapsed = card.classList.contains('collapsed');

  if (!isCollapsed) {
    card.classList.add('collapsed');
    card.classList.remove('active');
    document.querySelector(`.step-pill[data-step="${stepNum}"]`)?.classList.remove('active');
    syncStepControls();
    return;
  }

  openStep(stepNum, { scroll: true });
}

function expandAllSteps() {
  autoCollapse = false;
  const autoBox = document.getElementById('auto-collapse-input');
  if (autoBox) autoBox.checked = false;

  document.querySelectorAll('.step-card').forEach(card => {
    card.classList.remove('collapsed');
  });
  syncStepControls();

  studio?.syncBackingStore();
  renderer.syncBackingStore();
  redrawArena();
  if (!analysisCleared) refreshAnalysis();
  setStatus('Expanded all 5 steps (Auto-collapse paused).', 'info');
}

function collapseAllSteps() {
  document.querySelectorAll('.step-card').forEach(card => {
    card.classList.add('collapsed');
    card.classList.remove('active');
  });
  document.querySelectorAll('.step-pill').forEach(pill => {
    pill.classList.remove('active');
  });
  syncStepControls();
  setStatus('Collapsed all 5 steps.', 'info');
}

function openStep(stepNum, { scroll = true } = {}) {
  activeStep = stepNum;

  document.querySelectorAll('.step-card').forEach(card => {
    const n = Number(card.dataset.step);
    const shouldOpen = n === stepNum || (!autoCollapse && !card.classList.contains('collapsed'));
    card.classList.toggle('collapsed', !shouldOpen);
    card.classList.toggle('active', n === stepNum);
  });
  syncStepControls();

  document.querySelectorAll('.step-pill').forEach(pill => {
    pill.classList.toggle('active', Number(pill.dataset.step) === stepNum);
  });

  if (stepNum === 1) {
    studio?.syncBackingStore();
  }
  if (stepNum === 2) {
    renderer.syncBackingStore();
    redrawArena();
  }
  if (stepNum === 3 && !analysisCleared) {
    refreshAnalysis();
  }

  if (scroll) {
    const targetCard = document.getElementById(`step-${stepNum}`);
    targetCard?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function setPillDone(stepNum, done) {
  document.querySelector(`.step-pill[data-step="${stepNum}"]`)?.classList.toggle('done', Boolean(done));
}

function updateStepSummaries() {
  // Step 1: Design
  const rowCount = document.querySelectorAll('#config-tbody tr').length;
  const s1 = document.getElementById('step-1-summary');
  if (s1) {
    const modeTag = step1Mode === 'coded' ? ' · Coded' : '';
    if (rowCount === 0) s1.textContent = 'Empty';
    else if (loadedDesignLabel) s1.textContent = `${loadedDesignLabel} · ${rowCount} runs${modeTag}`;
    else s1.textContent = `${rowCount} config${rowCount === 1 ? '' : 's'}${modeTag}`;
  }
  setPillDone(1, rowCount > 0);

  // Step 2: Execute
  const s2 = document.getElementById('step-2-summary');
  if (s2) {
    if (collectedShots.length === 0) s2.textContent = 'Not run yet';
    else {
      const cfgCount = summarizeByConfig(collectedShots).length;
      const seedBit = activeSeed !== null ? ` · Seed ${activeSeed}` : '';
      s2.textContent = `${collectedShots.length} shots · ${cfgCount} configs${seedBit}`;
    }
  }
  setPillDone(2, collectedShots.length > 0);

  // Step 3: Analyse (live summary even while collapsed — helps Lab 6 loops)
  const s3 = document.getElementById('step-3-summary');
  let step3Done = false;
  if (s3) {
    if (analysisCleared) {
      s3.textContent = 'Cleared';
    } else if (collectedShots.length < 2) {
      s3.textContent = 'Waiting for data';
    } else {
      const response = document.getElementById('analysis-response-select')?.value || 'mean';
      const order = document.getElementById('analysis-model-select')?.value || 'auto';
      const r = analyzeCollectedShots(collectedShots, { order, response, designMeta: executedDesignMeta });
      if (!r.ok) {
        s3.textContent = r.reason;
      } else {
        step3Done = true;
        if (r.saturated) {
          const curv = r.curvature ? ` · Curv p=${fmtP(r.curvature.pValue)}` : '';
          s3.textContent = `Saturated · Lenth PSE ${r.lenth ? r.lenth.pse.toFixed(2) : '—'}${curv}`;
        } else {
          const lof = r.lackOfFit ? ` · LoF p=${fmtP(r.lackOfFit.pValue)}` : '';
          const curv = r.curvature ? ` · Curv p=${fmtP(r.curvature.pValue)}` : '';
          s3.textContent = `${cap(r.order)} · R² ${r.rSquared.toFixed(4)}${lof}${curv}`;
        }
      }
    }
  }
  setPillDone(3, step3Done);

  // Step 4: Optimise
  const s4 = document.getElementById('step-4-summary');
  const optimised = optRows.filter(r => r.result?.ok);
  if (s4) {
    if (optimised.length === 0) s4.textContent = 'No targets optimised';
    else {
      const targetsText = optimised.map(r => Number(r.target).toFixed(1).replace(/\.0$/, '')).join(', ');
      s4.textContent = `${optimised.length}/${optRows.length} optimised (${targetsText} m)`;
    }
  }
  setPillDone(4, optimised.length > 0);

  // Step 5: Confirm
  const s5 = document.getElementById('step-5-summary');
  const confirmed = confirmRows.filter(r => r.confirmation);
  if (s5) {
    if (confirmed.length === 0) {
      s5.textContent = confirmRows.length ? `${confirmRows.length} queued` : 'Not confirmed yet';
    } else {
      const shotsTotal = confirmed.reduce((sum, r) => sum + r.confirmation.n, 0);
      s5.textContent = `${confirmed.length} target${confirmed.length === 1 ? '' : 's'} confirmed · ${shotsTotal} shots`;
    }
  }
  setPillDone(5, confirmed.length > 0);
}

/* ------------------------------------------------------- per-step clear & reset */

function cancelIfAnimating() {
  if (cancelActiveAnimation) {
    const cancel = cancelActiveAnimation;
    cancelActiveAnimation = null;
    cancel();
  }
}

function clearStep1() {
  document.getElementById('config-tbody').innerHTML = '';
  const ds = document.getElementById('design-select');
  if (ds) ds.value = '';
  closeImportMapper();
  configSeq = 0;
  loadedDesignMeta = null;
  loadedDesignLabel = null;
  syncRunCountInput();
  showPreview();
  updateStepSummaries();
  setStatus('Step 1 design table cleared.', 'info');
}

function clearStep2() {
  cancelIfAnimating();
  document.getElementById('results-tbody').innerHTML = '';
  document.getElementById('summary-tbody').innerHTML = '';
  collectedShots = [];
  executedDesignMeta = null;
  batchSeq = 0;
  arenaBatch = null;
  analysisCleared = false;
  updateResultsCount();
  refreshSummary();
  refreshAnalysis();
  showPreview();
  updateStepSummaries();
  setStatus('Step 2 execution results cleared.', 'info');
}

function clearStep3() {
  analysisCleared = true;
  const resp = document.getElementById('analysis-response-select');
  const model = document.getElementById('analysis-model-select');
  if (resp) resp.value = 'mean';
  if (model) model.value = 'auto';

  const msgEl = document.getElementById('analysis-message');
  if (msgEl) {
    msgEl.textContent = 'Step 3 analysis cleared. Click Run Analysis to re-fit from Step 2 results.';
    msgEl.className = 'analysis-message';
  }
  document.getElementById('analysis-diagnostics')?.classList.add('hidden');
  document.getElementById('analysis-pareto')?.classList.add('hidden');
  document.getElementById('analysis-table-wrap')?.classList.add('hidden');
  document.getElementById('analysis-notes')?.classList.add('hidden');
  updateStepSummaries();
  setStatus('Step 3 analysis cleared.', 'info');
}

function clearStep4() {
  optRows = [{ target: selectedTarget() ?? 10, result: null }];
  const addInput = document.getElementById('opt-add-target-input');
  if (addInput) addInput.value = '';
  const msgEl = document.getElementById('opt-message');
  if (msgEl) {
    msgEl.textContent = 'Add one or more target distances (one row per target), then click Optimise All Targets.';
    msgEl.className = 'analysis-message';
  }
  renderOptTable();
  updateStepSummaries();
  setStatus('Step 4 optimisation results cleared.', 'info');
}

function clearStep5() {
  confirmRows = [];
  const banner = document.getElementById('confirm-summary-banner');
  if (banner) {
    banner.textContent = '';
    banner.classList.add('hidden');
  }
  renderConfirmTable();
  updateStepSummaries();
  setStatus('Step 5 confirmation results cleared.', 'info');
}

function cleanSlate() {
  cancelIfAnimating();

  // Step 1
  document.getElementById('config-tbody').innerHTML = '';
  const ds = document.getElementById('design-select');
  if (ds) ds.value = '';
  closeImportMapper();
  step1Mode = 'actual';
  syncModeButtons();
  codingWindowKey = 'screening';
  codingLevels = cloneCodingWindow('screening');
  const panel = document.getElementById('factors-diagram-panel');
  const toggleBtn = document.getElementById('toggle-factors-panel-btn');
  if (panel) panel.classList.remove('hidden');
  if (toggleBtn) {
    toggleBtn.textContent = '📐 Hide Catapult Studio & Levels';
    toggleBtn.setAttribute('aria-expanded', 'true');
  }
  renderCodingLevelsTable();
  updateConfigTableHeaders();
  studio?.reset();
  if (studio) studio.setSlowMo(false);
  syncSlowMoButton(false);
  setHighlightedItem('all', { animate: false });
  configSeq = 0;
  loadedDesignMeta = null;
  loadedDesignLabel = null;
  syncRunCountInput();

  // Step 2
  const rep = document.getElementById('replicates-input');
  const seed = document.getElementById('seed-input');
  const target = document.getElementById('target-input');
  const skip = document.getElementById('skip-anim-input');
  if (rep) rep.value = '1';
  if (seed) seed.value = '';
  if (target) target.value = '';
  if (skip) skip.checked = false;
  setNoiseScale(DEFAULT_NOISE_SCALE);
  setResultsTab('raw');
  document.getElementById('results-tbody').innerHTML = '';
  document.getElementById('summary-tbody').innerHTML = '';
  collectedShots = [];
  executedDesignMeta = null;
  batchSeq = 0;
  arenaBatch = null;
  activeSeed = null;
  rng = Math.random;

  // Step 3
  analysisCleared = false;
  const resp = document.getElementById('analysis-response-select');
  const model = document.getElementById('analysis-model-select');
  if (resp) resp.value = 'mean';
  if (model) model.value = 'auto';

  // Step 4
  optRows = [{ target: 10, result: null }];
  const strat = document.getElementById('opt-strategy-select');
  const addOpt = document.getElementById('opt-add-target-input');
  const optMsg = document.getElementById('opt-message');
  if (strat) strat.value = 'robust';
  if (addOpt) addOpt.value = '';
  if (optMsg) {
    optMsg.textContent = 'Add one or more target distances (one row per target), then click Optimise All Targets.';
    optMsg.className = 'analysis-message';
  }
  renderOptTable();

  // Step 5
  confirmRows = [];
  const cRep = document.getElementById('confirm-replicates-input');
  const cSeed = document.getElementById('confirm-seed-input');
  const cBanner = document.getElementById('confirm-summary-banner');
  if (cRep) cRep.value = '30';
  if (cSeed) cSeed.value = '';
  if (cBanner) {
    cBanner.textContent = '';
    cBanner.classList.add('hidden');
  }
  renderConfirmTable();

  // Restore Auto-collapse, collapse 2–5, open Step 1, refresh displays.
  autoCollapse = true;
  const autoBox = document.getElementById('auto-collapse-input');
  if (autoBox) autoBox.checked = true;
  document.querySelectorAll('.step-card').forEach(card => {
    const isOne = Number(card.dataset.step) === 1;
    card.classList.toggle('collapsed', !isOne);
    card.classList.toggle('active', isOne);
  });
  openStep(1, { scroll: false });
  syncStepControls();
  updateResultsCount();
  refreshSummary();
  refreshAnalysis();
  showPreview();
  updateStepSummaries();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setStatus('Clean slate — all 5 steps reset. Ready at Step 1.', 'info');
}

/* ----------------------------------------------------------- noise & target */

function formatNoiseScale(val) {
  return String(Math.round(val * 1000) / 1000);
}

function populateNoiseOptions() {
  const select = document.getElementById('noise-select');
  if (!select) return;

  for (const preset of NOISE_PRESETS) {
    const option = document.createElement('option');
    option.value = String(preset.value);
    option.textContent = `${preset.value}x - ${preset.label.replace(/ \(default\)$/, '')}`;
    option.title = preset.note;
    if (preset.value === DEFAULT_NOISE_SCALE) option.selected = true;
    select.appendChild(option);
  }
}

function setNoiseScale(rawValue, { source = 'api' } = {}) {
  const parsed = Number(rawValue);
  const clamped = Number.isFinite(parsed) ? clamp(parsed, 0, 5) : DEFAULT_NOISE_SCALE;
  const val = Math.round(clamped * 1000) / 1000;

  const numInput = document.getElementById('noise-scale-input');
  if (numInput && source !== 'input') {
    numInput.value = formatNoiseScale(val);
  }

  const slider = document.getElementById('noise-slider');
  if (slider) {
    slider.value = String(Math.min(1, val));
  }

  const select = document.getElementById('noise-select');
  if (select) {
    select.querySelector('option[value="custom"]')?.remove();
    const matched = NOISE_PRESETS.find(p => Math.abs(p.value - val) < 1e-6);
    if (matched) {
      select.value = String(matched.value);
    } else {
      const custom = document.createElement('option');
      custom.value = 'custom';
      custom.textContent = `Custom (${formatNoiseScale(val)}x)`;
      select.appendChild(custom);
      select.value = 'custom';
    }
  }

  updateNoiseVisualState();
  syncConfirmNoisePill();
  studio?.syncToCodingWindow({ resetToCentre: false });
}

function selectedNoiseScale() {
  const numInput = document.getElementById('noise-scale-input');
  if (numInput && numInput.value !== '') {
    const raw = Number(numInput.value);
    if (Number.isFinite(raw)) return Math.round(clamp(raw, 0, 5) * 1000) / 1000;
  }
  const raw = Number(document.getElementById('noise-select')?.value);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_NOISE_SCALE;
}

function updateNoiseVisualState() {
  const scale = selectedNoiseScale();
  const targets = [
    document.getElementById('noise-select'),
    document.getElementById('noise-scale-input')
  ].filter(Boolean);
  for (const el of targets) {
    el.classList.remove('noise-elevated', 'noise-off');
    if (scale === 0) el.classList.add('noise-off');
    else if (scale !== DEFAULT_NOISE_SCALE) el.classList.add('noise-elevated');
  }
}

function syncConfirmNoisePill() {
  const pill = document.getElementById('confirm-noise-pill');
  if (pill) pill.textContent = `Random Effects: ${formatNoiseScale(selectedNoiseScale())}x`;
}

function selectedTarget() {
  const raw = document.getElementById('target-input')?.value.trim();
  if (!raw) return null;
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? val : null;
}

/* -------------------------------------------------------------- status bar */

function setStatus(message, tone = 'info') {
  const el = document.getElementById('status-bar');
  if (!el) return;
  el.textContent = message;
  el.className = `status-bar global-status status-${tone}`;
  el.hidden = !message;
}

/* ------------------------------------------------------- animation & arena */

function computeMarkerStacks(shots, minGapPx = 30) {
  const placed = shots
    .map((shot, idx) => ({ idx, px: renderer.toPx(shot.distance) }))
    .sort((a, b) => a.px - b.px);

  const lastPxAtLevel = [];
  const stacks = new Array(shots.length).fill(0);

  for (const item of placed) {
    let level = 0;
    while (level < lastPxAtLevel.length && item.px - lastPxAtLevel[level] < minGapPx) {
      level++;
    }
    lastPxAtLevel[level] = item.px;
    stacks[item.idx] = level;
  }
  return stacks;
}

function redrawArena() {
  if (arenaBatch) {
    drawBatchResult(arenaBatch);
    return;
  }

  const first = (readConfigs({ silent: true }) ?? [])[0];
  const targetM = selectedTarget();
  if (targetM !== null) renderer.fitToRange(targetM, 2);
  else renderer.resetScale();
  renderer.clear();

  if (!first) {
    renderer.drawBase(105);
    renderer.drawArm(140, 3, true);
    renderer.drawTargetMarker(targetM);
    return;
  }

  const launch = calculateLaunch(
    first.pullBackAngle, first.stopAngle, first.bungeePosition,
    first.armHole, first.pinElevation
  );
  renderer.drawBase(launch.effectiveStopAngle);
  renderer.drawArm(first.pullBackAngle, first.armHole, true);
  renderer.drawTargetMarker(targetM);
}

function showPreview() {
  cancelIfAnimating();
  arenaBatch = null;
  redrawArena();
}

function drawBatchResult(batch) {
  const { shots, stopAngle, armHole } = batch;
  const targetM = selectedTarget();

  renderer.fitToRange(
    Math.max(1, targetM ?? 0, ...shots.map(s => s.distance)),
    Math.max(1, ...shots.map(s => apexHeight(s.launch)))
  );
  renderer.clear();
  renderer.drawTargetMarker(targetM);
  renderer.drawBase(stopAngle);
  renderer.drawArm(stopAngle, armHole, false);

  const stacks = computeMarkerStacks(shots);
  shots.forEach((shot, i) => {
    const arc = [];
    for (let step = 0; step <= 60; step++) {
      arc.push(trajectoryAt(shot.launch, (step / 60) * shot.launch.flightTime, shot.rangeScale));
    }
    renderer.drawTrajectory(arc, shot.color);
    renderer.drawProjectile(shot.distance, 0, shot.color);
    renderer.drawLandingMarker(shot.distance, `#${shot.config.id}`, shot.color, stacks[i]);
  });
}

/* ----------------------------------- Step 1: X/Y diagram, levels & grid */

const FACTOR_HEADER_IDS = {
  pullBackAngle: 'th-pull',
  stopAngle: 'th-stop',
  bungeePosition: 'th-bungee',
  armHole: 'th-arm',
  pinElevation: 'th-pin'
};

const FACTOR_DESCRIPTIONS = {
  A: 'Arm loading angle. Higher pull-back stretches the band further and stores more elastic energy.',
  B: 'Mechanical arm stop angle. Controls the initial launch trajectory angle (lofted vs. flat).',
  C: 'Rubber band stiffness setting (88 to 200 N/m). Primary driver of both energy and variation.',
  D: 'Cup placement along the arm (0.6 to 1.0 m from pivot). Trades radius against rotational inertia.',
  E: 'Raises the stop pin by +1.5° per unit, shifting the effective release angle slightly higher.'
};

const MAPPER_ROLE_OPTIONS = [
  ['ignore', 'Ignore'],
  ['pullBackAngle', 'A · Pull-back'],
  ['stopAngle', 'B · Stop Angle'],
  ['bungeePosition', 'C · Bungee'],
  ['armHole', 'D · Arm Hole'],
  ['pinElevation', 'E · Pin Elev'],
  ['repCol', 'Replicate / Shot'],
  ['orderCol', 'Run / StdOrder'],
  ['batchCol', 'Batch']
];

function syncModeButtons() {
  const actualBtn = document.getElementById('mode-actual-btn');
  const codedBtn = document.getElementById('mode-coded-btn');
  if (actualBtn) {
    actualBtn.classList.toggle('active', step1Mode === 'actual');
    actualBtn.setAttribute('aria-pressed', String(step1Mode === 'actual'));
  }
  if (codedBtn) {
    codedBtn.classList.toggle('active', step1Mode === 'coded');
    codedBtn.setAttribute('aria-pressed', String(step1Mode === 'coded'));
  }
}

function toggleFactorsPanel() {
  const panel = document.getElementById('factors-diagram-panel');
  const btn = document.getElementById('toggle-factors-panel-btn');
  if (!panel) return;
  const hidden = panel.classList.toggle('hidden');
  if (btn) {
    btn.textContent = hidden ? '📐 Show Catapult Studio & Levels' : '📐 Hide Catapult Studio & Levels';
    btn.setAttribute('aria-expanded', String(!hidden));
  }
  if (!hidden) studio?.syncBackingStore();
}

function updateConfigTableHeaders() {
  for (const f of codingLevels) {
    const th = document.getElementById(FACTOR_HEADER_IDS[f.key]);
    if (!th) continue;
    const b = FACTOR_BOUNDS[f.key];
    const u = f.unit;
    if (step1Mode === 'coded') {
      th.innerHTML = `${f.letter} &middot; ${escHtml(f.name)}<br><small>&minus;1: ${formatCompactNum(f.low, 2)}${u} &middot; +1: ${formatCompactNum(f.high, 2)}${u}</small>`;
    } else {
      th.innerHTML = `${f.letter} &middot; ${escHtml(f.name)}<br><small>${b.min}${u} &ndash; ${b.max}${u}</small>`;
    }
  }
}

function readRowInputs(tr) {
  const values = [];
  for (const key of Object.keys(INPUT_SELECTORS)) {
    const inp = tr.querySelector(INPUT_SELECTORS[key]);
    values.push(parseFloat(inp?.value));
  }
  return values;
}

function updateCellTooltips() {
  const rows = document.querySelectorAll('#config-tbody tr');
  for (const tr of rows) {
    const raw = readRowInputs(tr);
    codingLevels.forEach((f, idx) => {
      const inp = tr.querySelector(INPUT_SELECTORS[f.key]);
      if (!inp) return;
      if (!Number.isFinite(raw[idx])) {
        inp.title = '';
        return;
      }
      if (step1Mode === 'coded') {
        const centre = (f.low + f.high) / 2;
        const half = (f.high - f.low) / 2;
        const actual = centre + raw[idx] * half;
        inp.title = `Actual: ${formatCompactNum(actual, 3)}${f.unit}`;
      } else {
        const centre = (f.low + f.high) / 2;
        const half = (f.high - f.low) / 2;
        const coded = (raw[idx] - centre) / half;
        inp.title = `Coded: ${formatCompactNum(coded, 3)}`;
      }
    });
  }
}

function setStep1Mode(nextMode) {
  if (nextMode !== 'actual' && nextMode !== 'coded') return;
  if (nextMode === step1Mode) return;

  const rows = [...document.querySelectorAll('#config-tbody tr')];
  const convertedRows = [];

  for (const tr of rows) {
    const vals = readRowInputs(tr);
    const nextRow = codingLevels.map((f, i) => {
      const v = vals[i];
      if (!Number.isFinite(v)) return null;
      if (step1Mode === 'actual' && nextMode === 'coded') {
        if (f.halfRange === 0) return 0;
        return (v - f.centre) / f.halfRange;
      }
      const b = FACTOR_BOUNDS[f.key];
      return clamp(f.centre + v * f.halfRange, b.min, b.max);
    });
    convertedRows.push(nextRow);
  }

  step1Mode = nextMode;
  syncModeButtons();

  rows.forEach((tr, rIdx) => {
    const nextVals = convertedRows[rIdx];
    codingLevels.forEach((f, cIdx) => {
      const inp = tr.querySelector(INPUT_SELECTORS[f.key]);
      if (!inp) return;
      const v = nextVals[cIdx];
      inp.value = v === null ? '' : formatCompactNum(v, 4);
    });
  });

  updateConfigTableHeaders();
  updateCellTooltips();
  updateStepSummaries();
  showPreview();
  setStatus(
    nextMode === 'coded'
      ? `Switched Step 1 to Coded (−1 / +1) mode using ${codingWindowKey === 'custom' ? 'Custom' : (CODING_WINDOWS[codingWindowKey]?.label ?? 'current')} DOE levels.`
      : 'Switched Step 1 to Actual (Uncoded) physical units.',
    'info'
  );
}

function setCodingWindow(key) {
  if (!CODING_WINDOWS[key]) return;
  codingWindowKey = key;
  codingLevels = cloneCodingWindow(key);
  const sel = document.getElementById('coding-window-select');
  if (sel) sel.value = key;
  renderCodingLevelsTable();
  updateConfigTableHeaders();
  studio?.syncToCodingWindow({ resetToCentre: true });
  updateCallout();
  updateCellTooltips();
  showPreview();
}

function renderCodingLevelsTable() {
  const tbody = document.getElementById('coding-levels-tbody');
  const sel = document.getElementById('coding-window-select');
  if (sel) sel.value = codingWindowKey;
  if (!tbody) return;

  tbody.innerHTML = codingLevels.map(f => {
    const b = FACTOR_BOUNDS[f.key];
    const span = b.max - b.min;
    const centre = (f.low + f.high) / 2;
    const lowPct = clamp(((f.low - b.min) / span) * 100, 0, 100);
    const widthPct = Math.max(2, clamp(((f.high - f.low) / span) * 100, 0, 100 - lowPct));
    const centrePct = clamp(((centre - b.min) / span) * 100, 0, 100);
    const activeCls = highlightedItem === f.letter ? ' class="is-highlighted"' : '';

    return `
      <tr data-factor-letter="${f.letter}" data-factor-key="${f.key}"${activeCls}>
        <td class="level-factor-cell">${f.letter} &middot; ${escHtml(f.name)}</td>
        <td class="level-phys-cell">${b.min}&ndash;${b.max}${f.unit}</td>
        <td class="level-bar-cell">
          <div class="range-track" title="Physical ${b.min}–${b.max}${f.unit} | DOE ${formatCompactNum(f.low, 2)}–${formatCompactNum(f.high, 2)}${f.unit}">
            <div class="range-doe-fill" style="left:${lowPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%"></div>
            <div class="range-doe-centre" style="left:${centrePct.toFixed(1)}%"></div>
          </div>
        </td>
        <td><input type="number" class="level-input" data-factor-key="${f.key}" data-bound="low" min="${b.min}" max="${b.max}" step="${b.step}" value="${formatCompactNum(f.low, 3)}" aria-label="${f.name} low (-1) level"></td>
        <td class="level-centre-cell">${formatCompactNum(centre, 3)}${f.unit}</td>
        <td><input type="number" class="level-input" data-factor-key="${f.key}" data-bound="high" min="${b.min}" max="${b.max}" step="${b.step}" value="${formatCompactNum(f.high, 3)}" aria-label="${f.name} high (+1) level"></td>
        <td class="level-anim-cell"><button class="btn-anim-factor" type="button" data-factor-letter="${f.letter}" title="Animate ${f.letter} · ${escHtml(f.name)} from −1 to +1 on the catapult">&#9654;</button></td>
      </tr>
    `;
  }).join('');
}

function handleLevelInputChange(e) {
  const inp = e.target.closest('input.level-input');
  if (!inp) return;
  const key = inp.dataset.factorKey;
  const tr = inp.closest('tr');
  const f = codingLevels.find(item => item.key === key);
  if (!f || !tr) return;

  const b = FACTOR_BOUNDS[key];
  const lowInp = tr.querySelector('input[data-bound="low"]');
  const highInp = tr.querySelector('input[data-bound="high"]');
  const lowVal = Number(lowInp?.value);
  const highVal = Number(highInp?.value);

  const valid = Number.isFinite(lowVal) && Number.isFinite(highVal)
    && lowVal >= b.min && highVal <= b.max && lowVal < highVal;

  if (!valid) {
    lowInp?.classList.toggle('level-input-error', !Number.isFinite(lowVal) || lowVal < b.min || lowVal >= highVal);
    highInp?.classList.toggle('level-input-error', !Number.isFinite(highVal) || highVal > b.max || lowVal >= highVal);
    return;
  }

  lowInp?.classList.remove('level-input-error');
  highInp?.classList.remove('level-input-error');

  f.low = lowVal;
  f.high = highVal;
  codingWindowKey = 'custom';
  const sel = document.getElementById('coding-window-select');
  if (sel) sel.value = 'custom';

  const span = b.max - b.min;
  const centre = (f.low + f.high) / 2;
  const lowPct = clamp(((f.low - b.min) / span) * 100, 0, 100);
  const widthPct = Math.max(2, clamp(((f.high - f.low) / span) * 100, 0, 100 - lowPct));
  const centrePct = clamp(((centre - b.min) / span) * 100, 0, 100);

  const fill = tr.querySelector('.range-doe-fill');
  const tick = tr.querySelector('.range-doe-centre');
  const cCell = tr.querySelector('.level-centre-cell');
  if (fill) {
    fill.style.left = `${lowPct.toFixed(1)}%`;
    fill.style.width = `${widthPct.toFixed(1)}%`;
  }
  if (tick) tick.style.left = `${centrePct.toFixed(1)}%`;
  if (cCell) cCell.textContent = `${formatCompactNum(centre, 3)}${f.unit}`;

  updateConfigTableHeaders();
  studio?.syncToCodingWindow({ resetToCentre: false });
  updateCallout();
  updateCellTooltips();
  showPreview();
}

const HIGHLIGHT_SEQUENCE = ['all', 'A', 'B', 'C', 'D', 'E', 'Y'];

function stepHighlight(delta, { animate = false } = {}) {
  const idx = HIGHLIGHT_SEQUENCE.indexOf(highlightedItem);
  const nextIdx = ((idx < 0 ? 0 : idx) + delta + HIGHLIGHT_SEQUENCE.length) % HIGHLIGHT_SEQUENCE.length;
  const nextId = HIGHLIGHT_SEQUENCE[nextIdx];
  setHighlightedItem(nextId, { animate: animate && nextId !== 'all' });
}

function syncTourButton(running) {
  const btn = document.getElementById('studio-tour-btn');
  if (!btn) return;
  btn.textContent = running ? '■ Stop Tour' : '▶ Demo Tour';
  btn.classList.toggle('primary', running);
  btn.classList.toggle('secondary', !running);
}

function syncSlowMoButton(enabled) {
  const btn = document.getElementById('studio-slowmo-btn');
  if (!btn) return;
  btn.textContent = enabled ? '🐢 Slow-Mo: 0.5×' : '🐢 Slow-Mo';
  btn.classList.toggle('slowmo-active', Boolean(enabled));
  btn.setAttribute('aria-pressed', String(Boolean(enabled)));
}

function renderStudioTelemetry(s, info = {}) {
  const el = document.getElementById('studio-telemetry');
  if (!el || !s) return;
  const { launch, sigma, noiseScale = DEFAULT_NOISE_SCALE } = info;
  const yChip = launch?.valid
    ? `<span class="tel-chip tel-y">Ŷ <strong>${launch.distance.toFixed(2)} m</strong> &middot; &sigma; &plusmn;<strong>${sigma.toFixed(2)} m</strong></span>`
    : `<span class="tel-chip tel-dud">No launch: ${escHtml(launch?.reason || 'pull-back ≤ stop + pin')}</span>`;

  el.innerHTML = `
    <span class="tel-chip">A <strong>${formatCompactNum(s.pullBackAngle, 1)}&deg;</strong></span>
    <span class="tel-chip">B <strong>${formatCompactNum(s.stopAngle, 1)}&deg;</strong></span>
    <span class="tel-chip">C <strong>${formatCompactNum(s.bungeePosition, 2)}</strong></span>
    <span class="tel-chip">D <strong>${formatCompactNum(s.armHole, 2)}</strong></span>
    <span class="tel-chip">E <strong>${formatCompactNum(s.pinElevation, 2)}</strong></span>
    ${yChip}
    <span class="tel-tip">Drag handles A&ndash;E on canvas &middot; Double-click arm to fire &middot; Noise ${formatNoiseScale(noiseScale)}x</span>
  `;
}

function addStudioSettingsToDesign() {
  if (!studio) return;
  const s = studio.getSettings();
  loadedDesignMeta = null;
  loadedDesignLabel = null;
  addConfigRow(
    Number(formatCompactNum(s.pullBackAngle, 2)),
    Number(formatCompactNum(s.stopAngle, 2)),
    Number(formatCompactNum(s.bungeePosition, 2)),
    Number(formatCompactNum(s.armHole, 2)),
    Number(formatCompactNum(s.pinElevation, 2))
  );
  showPreview();
  updateStepSummaries();
  setStatus(
    `Added studio settings (A=${formatCompactNum(s.pullBackAngle, 1)}°, B=${formatCompactNum(s.stopAngle, 1)}°, C=${formatCompactNum(s.bungeePosition, 2)}, D=${formatCompactNum(s.armHole, 2)}, E=${formatCompactNum(s.pinElevation, 2)}) to Step 1 design table.`,
    'success'
  );
}

function syncHighlightUI(id) {
  highlightedItem = id || 'all';
  document.querySelectorAll('.hl-pill[data-hl-btn]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.hlBtn === highlightedItem);
  });
  document.querySelectorAll('#coding-levels-tbody tr[data-factor-letter]').forEach(tr => {
    tr.classList.toggle('is-highlighted', tr.dataset.factorLetter === highlightedItem);
  });
  updateCallout();
}

function updateCallout() {
  const el = document.getElementById('factor-callout');
  if (!el) return;
  if (highlightedItem === 'all') {
    el.innerHTML = '<strong>All factors (X) &rarr; Y:</strong> Click any factor pill A&ndash;E (or <strong>&#9654;</strong> below) to fire live <strong>&minus;1 vs +1 comparison shots</strong>, click <strong>&#128034; Slow-Mo</strong> to inspect release mechanics at 0.5&times;, click <strong>&#9654; Demo Tour</strong>, or drag any handle directly on the catapult.';
    return;
  }
  if (highlightedItem === 'Y') {
    el.innerHTML = '<strong>Y &middot; Distance from Pivot (m) &amp; Variation (&sigma;):</strong> Distance is measured from 0 m at the pivot to landing on the yellow tape (zoomed in the 10&times; loupe). The translucent bell curve shows predicted <em>&plusmn;2&sigma;</em>; the 5-shot burst reveals emergent scatter from replicates.';
    return;
  }
  const f = codingLevels.find(item => item.letter === highlightedItem);
  if (!f) return;
  const b = FACTOR_BOUNDS[f.key];
  const centre = (f.low + f.high) / 2;
  el.innerHTML = `<strong>${f.letter} &middot; ${escHtml(f.name)}:</strong> Physical ${b.min}&ndash;${b.max}${f.unit} &nbsp;|&nbsp; DOE &minus;1 = <strong>${formatCompactNum(f.low, 3)}${f.unit}</strong>, 0 = <strong>${formatCompactNum(centre, 3)}${f.unit}</strong>, +1 = <strong>${formatCompactNum(f.high, 3)}${f.unit}</strong>. ${FACTOR_DESCRIPTIONS[f.letter]}`;
}

function setHighlightedItem(id, { animate = false } = {}) {
  const next = id || 'all';
  syncHighlightUI(next);
  studio?.setHighlighted(next, { animate });
}

function syncRunCountInput() {
  const input = document.getElementById('run-count-input');
  if (!input) return;
  const count = document.querySelectorAll('#config-tbody tr').length;
  input.value = String(Math.max(1, count));
}

function renumberConfigRows() {
  const rows = document.querySelectorAll('#config-tbody tr');
  rows.forEach((tr, index) => {
    tr.dataset.id = index + 1;
    const badge = tr.querySelector('.row-num-badge');
    if (badge) badge.textContent = `#${index + 1}`;
  });
  configSeq = rows.length;
  syncRunCountInput();
}

function setRunCount(rawValue) {
  const parsed = Number.parseInt(String(rawValue ?? '').trim(), 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
    syncRunCountInput();
    setStatus('Runs must be a whole number between 1 and 64.', 'error');
    return;
  }

  const target = clamp(parsed, 1, 64);
  const wasClamped = target !== parsed;
  const tbody = document.getElementById('config-tbody');
  if (!tbody) return;
  const current = tbody.querySelectorAll('tr').length;

  if (target > current) {
    for (let i = 0; i < target - current; i++) addConfigRow();
  } else if (target < current) {
    for (let i = 0; i < current - target; i++) {
      tbody.lastElementChild?.remove();
    }
    renumberConfigRows();
  } else {
    syncRunCountInput();
  }

  if (target !== current) {
    loadedDesignMeta = null;
    loadedDesignLabel = null;
  }
  showPreview();
  updateStepSummaries();
  setStatus(
    `Set design table to ${target} run${target === 1 ? '' : 's'}${wasClamped ? ' (clamped to 1–64)' : ''}.`,
    'info'
  );
}

function addConfigRow(
  pull = FACTOR_BOUNDS.pullBackAngle.default,
  stop = FACTOR_BOUNDS.stopAngle.default,
  bungee = FACTOR_BOUNDS.bungeePosition.default,
  arm = FACTOR_BOUNDS.armHole.default,
  pin = FACTOR_BOUNDS.pinElevation.default
) {
  configSeq++;
  const tr = document.createElement('tr');
  tr.dataset.id = configSeq;

  const actualObj = {
    pullBackAngle: pull,
    stopAngle: stop,
    bungeePosition: bungee,
    armHole: arm,
    pinElevation: pin
  };
  const encodedVals = step1Mode === 'coded' ? encode(actualObj, codingLevels) : null;

  const cell = (idx, f, cls) => {
    const val = step1Mode === 'coded' ? formatCompactNum(encodedVals[idx], 4) : actualObj[f.key];
    return `<td class="grid-cell"><input type="text" inputmode="decimal" value="${val}" class="grid-input ${cls}" data-col="${idx}" data-factor-letter="${f.letter}" aria-label="${f.letter} ${f.name}"></td>`;
  };

  tr.innerHTML = `
    <td class="grid-row-num"><span class="row-num-badge">#${configSeq}</span></td>
    ${cell(0, codingLevels[0], 'inp-pull')}
    ${cell(1, codingLevels[1], 'inp-stop')}
    ${cell(2, codingLevels[2], 'inp-bungee')}
    ${cell(3, codingLevels[3], 'inp-arm')}
    ${cell(4, codingLevels[4], 'inp-pin')}
    <td class="grid-action"><button class="btn-row-del btn-delete-row" type="button" title="Remove run" aria-label="Remove run">&times;</button></td>
  `;

  document.getElementById('config-tbody').appendChild(tr);
  renumberConfigRows();
  updateCellTooltips();
}

function handleGridKeydown(e) {
  const inp = e.target.closest('input.grid-input');
  if (!inp) return;
  const tr = inp.closest('tr');
  const tbody = tr?.parentElement;
  if (!tr || !tbody) return;
  const col = Number(inp.dataset.col);
  const rows = [...tbody.querySelectorAll('tr')];
  const rIdx = rows.indexOf(tr);

  const focusCell = (rowIdx, colIdx) => {
    const target = rows[rowIdx]?.querySelector(`input.grid-input[data-col="${colIdx}"]`);
    if (target) {
      e.preventDefault();
      target.focus();
      target.select();
    }
  };

  if (e.key === 'ArrowDown' || e.key === 'Enter') {
    focusCell(rIdx + 1, col);
  } else if (e.key === 'ArrowUp') {
    focusCell(rIdx - 1, col);
  } else if (e.key === 'ArrowLeft' && inp.selectionStart === 0 && inp.selectionEnd === 0 && col > 0) {
    focusCell(rIdx, col - 1);
  } else if (e.key === 'ArrowRight' && inp.selectionStart === inp.value.length && inp.selectionEnd === inp.value.length && col < 4) {
    focusCell(rIdx, col + 1);
  }
}

const DESIGN_LIBRARY = {
  'frac-iii': {
    label: '2^(5-2) res III',
    factors: FACTORS,
    meta: { type: 'fractional', k: 5, generators: ['D=AB', 'E=AC'] },
    build: () => fractionalFactorial2(5, ['D=AB', 'E=AC'])
  },
  'pb-12': {
    label: 'Plackett-Burman 12',
    factors: FACTORS,
    meta: { type: 'pb', k: 5, runs: 12 },
    build: () => plackettBurman(5, 12)
  },
  'frac-v': {
    label: '2^(5-1) res V',
    factors: FACTORS,
    meta: { type: 'fractional', k: 5, generators: ['E=ABCD'] },
    build: () => fractionalFactorial2(5, ['E=ABCD'])
  },
  'frac-v-cp': {
    label: '2^(5-1) res V + 4 CP',
    factors: FACTORS,
    meta: { type: 'fractional', k: 5, generators: ['E=ABCD'] },
    build: () => withCentrePoints(fractionalFactorial2(5, ['E=ABCD']), 4)
  },
  full: {
    label: '2^5 full factorial',
    factors: FACTORS,
    meta: { type: 'full', k: 5 },
    build: () => fullFactorial2(5)
  },
  'full-cp': {
    label: '2^5 full + 4 CP',
    factors: FACTORS,
    meta: { type: 'full', k: 5 },
    build: () => withCentrePoints(fullFactorial2(5), 4)
  },
  bbd: {
    label: 'Box-Behnken (3F)',
    factors: RSM_FACTORS,
    meta: { type: 'bbd', k: 3 },
    build: () => boxBehnken(3)
  }
};

function loadSelectedDesign() {
  const key = document.getElementById('design-select')?.value;
  const design = DESIGN_LIBRARY[key];
  if (!design) {
    setStatus('Choose a design from the list first.', 'error');
    return;
  }

  const useCustomLevels = codingWindowKey === 'custom' || codingWindowKey === 'full';
  if (!useCustomLevels) {
    setCodingWindow(key === 'bbd' ? 'rsm' : 'screening');
  }

  const activeLevels = useCustomLevels
    ? codingLevels.slice(0, design.factors.length)
    : design.factors;
  const rows = design.build();
  document.getElementById('config-tbody').innerHTML = '';
  configSeq = 0;

  for (const codedRow of rows) {
    const s = useCustomLevels
      ? {
          ...decode([0, 0, 0, 0, 0], codingLevels),
          ...decode(codedRow, activeLevels)
        }
      : settingsFor(codedRow, design.factors);
    addConfigRow(
      clamp(s.pullBackAngle, FACTOR_BOUNDS.pullBackAngle.min, FACTOR_BOUNDS.pullBackAngle.max),
      clamp(s.stopAngle, FACTOR_BOUNDS.stopAngle.min, FACTOR_BOUNDS.stopAngle.max),
      clamp(s.bungeePosition, FACTOR_BOUNDS.bungeePosition.min, FACTOR_BOUNDS.bungeePosition.max),
      clamp(s.armHole, FACTOR_BOUNDS.armHole.min, FACTOR_BOUNDS.armHole.max),
      clamp(s.pinElevation, FACTOR_BOUNDS.pinElevation.min, FACTOR_BOUNDS.pinElevation.max)
    );
  }

  loadedDesignMeta = design.meta;
  loadedDesignLabel = design.label;
  syncRunCountInput();
  showPreview();
  updateStepSummaries();
  const held = design.factors.length < 5
    ? ' Factors outside the design are held at their centre values.'
    : '';
  const windowNote = useCustomLevels ? ` (using ${codingWindowKey} DOE levels)` : '';
  setStatus(`Loaded ${design.label}: ${rows.length} runs${windowNote}.${held} Continue to Step 2: Execute.`, 'success');
}

function randomiseConfigTable() {
  const configs = readConfigs();
  if (!configs) return;
  if (configs.length < 2) {
    setStatus('Add at least two configurations to randomise run order.', 'error');
    return;
  }

  const shuffled = randomiseRunOrder(configs, Math.random);
  document.getElementById('config-tbody').innerHTML = '';
  configSeq = 0;
  for (const c of shuffled) {
    addConfigRow(c.pullBackAngle, c.stopAngle, c.bungeePosition, c.armHole, c.pinElevation);
  }
  showPreview();
  updateStepSummaries();
  setStatus(`Randomised order of ${shuffled.length} configurations. Note: seeded runs differ from standard order.`, 'info');
}

function applyImportedConfigs(parsed, { mode = 'replace', sourceLabel = 'data' } = {}) {
  if (!parsed || parsed.rows.length === 0) {
    setStatus(`Nothing imported from ${sourceLabel} - no valid numeric configuration rows found.`, 'error');
    return false;
  }

  if (mode === 'replace') {
    document.getElementById('config-tbody').innerHTML = '';
    configSeq = 0;
  }

  for (const r of parsed.rows) {
    addConfigRow(r.pullBackAngle, r.stopAngle, r.bungeePosition, r.armHole, r.pinElevation);
  }

  loadedDesignMeta = null;
  loadedDesignLabel = null;
  syncRunCountInput();
  showPreview();
  updateStepSummaries();

  const notes = [];
  if (parsed.collapsed) notes.push(`${parsed.collapsed} replicate row${parsed.collapsed === 1 ? '' : 's'} collapsed`);
  if (parsed.skipped) notes.push(`${parsed.skipped} non-numeric row${parsed.skipped === 1 ? '' : 's'} skipped`);
  if (parsed.clamped) notes.push(`${parsed.clamped} row${parsed.clamped === 1 ? '' : 's'} clamped to bounds`);
  const verb = mode === 'replace' ? 'Imported' : 'Appended';
  const suffix = notes.length ? ` (${notes.join(', ')})` : '';
  setStatus(`${verb} ${parsed.rows.length} run${parsed.rows.length === 1 ? '' : 's'} from ${sourceLabel}${suffix}.`, 'success');
  return true;
}

/* ------------------------------------------- Interactive Column Mapper UI */

function openImportMapper(text, sourceLabel = 'pasted table') {
  const panel = document.getElementById('import-mapper-panel');
  const ta = document.getElementById('paste-textarea');
  if (panel) panel.classList.remove('hidden');
  if (ta && ta.value !== text) ta.value = text;
  refreshMapperFromText(text, sourceLabel);
}

function closeImportMapper() {
  mapperState = null;
  const panel = document.getElementById('import-mapper-panel');
  const ta = document.getElementById('paste-textarea');
  if (ta) ta.value = '';
  if (panel) panel.classList.add('hidden');
  document.getElementById('mapper-controls')?.classList.add('hidden');
  document.getElementById('mapper-preview-wrap')?.classList.add('hidden');
  document.getElementById('mapper-summary')?.classList.add('hidden');
  const repBtn = document.getElementById('mapper-replace-btn');
  const appBtn = document.getElementById('mapper-append-btn');
  if (repBtn) repBtn.disabled = true;
  if (appBtn) appBtn.disabled = true;
}

function refreshMapperFromText(text, sourceLabel = 'pasted table') {
  const raw = String(text ?? '');
  if (!raw.trim()) {
    mapperState = null;
    document.getElementById('mapper-controls')?.classList.add('hidden');
    document.getElementById('mapper-preview-wrap')?.classList.add('hidden');
    document.getElementById('mapper-summary')?.classList.add('hidden');
    const repBtn = document.getElementById('mapper-replace-btn');
    const appBtn = document.getElementById('mapper-append-btn');
    if (repBtn) repBtn.disabled = true;
    if (appBtn) appBtn.disabled = true;
    return;
  }

  const inspected = inspectTabularText(raw);
  mapperState = {
    rawText: raw,
    sourceLabel,
    inspected,
    mapping: [...inspected.mapping],
    hasHeader: inspected.hasHeader,
    scale: inspected.suggestedScale,
    windowKey: codingWindowKey,
    collapseReplicates: inspected.hasReplicates
  };
  renderImportMapper();
}

function setMapperScale(scale) {
  if (!mapperState || (scale !== 'actual' && scale !== 'coded')) return;
  mapperState.scale = scale;
  renderImportMapper();
}

function handleMapperRoleChange(e) {
  const sel = e.target.closest('select.mapper-role-select');
  if (!sel || !mapperState) return;
  const colIdx = Number(sel.dataset.colIndex);
  const role = sel.value;

  // Prevent duplicate assignments for unique roles.
  if (role !== 'ignore') {
    mapperState.mapping = mapperState.mapping.map((existing, idx) => (
      idx !== colIdx && existing === role ? 'ignore' : existing
    ));
  }
  mapperState.mapping[colIdx] = role;
  renderImportMapper();
}

function mapperCodingFactors() {
  if (!mapperState) return codingLevels;
  if (mapperState.windowKey === 'custom') return codingLevels;
  return CODING_WINDOWS[mapperState.windowKey]?.factors ?? codingLevels;
}

function renderImportMapper() {
  if (!mapperState) return;
  const { inspected, mapping, hasHeader, scale, windowKey, collapseReplicates } = mapperState;

  const controls = document.getElementById('mapper-controls');
  const previewWrap = document.getElementById('mapper-preview-wrap');
  const table = document.getElementById('mapper-preview-table');
  const summary = document.getElementById('mapper-summary');
  const badge = document.getElementById('mapper-detect-badge');
  const actualBtn = document.getElementById('mapper-scale-actual');
  const codedBtn = document.getElementById('mapper-scale-coded');
  const winSel = document.getElementById('mapper-window-select');
  const hdrCheck = document.getElementById('mapper-header-check');
  const colWrap = document.getElementById('mapper-collapse-wrap');
  const colCheck = document.getElementById('mapper-collapse-check');
  const repBtn = document.getElementById('mapper-replace-btn');
  const appBtn = document.getElementById('mapper-append-btn');

  controls?.classList.remove('hidden');
  previewWrap?.classList.remove('hidden');
  summary?.classList.remove('hidden');

  if (actualBtn) {
    actualBtn.classList.toggle('active', scale === 'actual');
    actualBtn.setAttribute('aria-pressed', String(scale === 'actual'));
  }
  if (codedBtn) {
    codedBtn.classList.toggle('active', scale === 'coded');
    codedBtn.setAttribute('aria-pressed', String(scale === 'coded'));
  }
  if (badge) {
    badge.textContent = inspected.suggestedScale === 'coded'
      ? 'Auto: Coded (−1 / +1)'
      : 'Auto: Actual';
  }
  if (winSel) {
    winSel.classList.toggle('hidden', scale !== 'coded');
    winSel.value = windowKey;
  }
  if (hdrCheck) hdrCheck.checked = hasHeader;
  const hasRepRole = mapping.includes('repCol');
  if (colWrap) colWrap.classList.toggle('hidden', !hasRepRole);
  if (colCheck) colCheck.checked = collapseReplicates;

  const headers = hasHeader
    ? inspected.allRows[0]
    : Array.from({ length: inspected.colCount }, (_, i) => `Col ${i + 1}`);
  const previewRows = (hasHeader ? inspected.allRows.slice(1) : inspected.allRows).slice(0, 6);

  const colClass = role => {
    if (role === 'ignore') return 'col-ignored';
    if (role === 'repCol' || role === 'orderCol' || role === 'batchCol') return 'col-meta';
    return 'col-mapped';
  };

  if (table) {
    const roleRow = mapping.map((role, idx) => `
      <th class="${colClass(role)}">
        <select class="mapper-role-select" data-col-index="${idx}" aria-label="Role for column ${idx + 1}">
          ${MAPPER_ROLE_OPTIONS.map(([val, lbl]) => (
            `<option value="${val}"${val === role ? ' selected' : ''}>${lbl}</option>`
          )).join('')}
        </select>
      </th>
    `).join('');

    const headerRow = headers.map((h, idx) => (
      `<th class="${colClass(mapping[idx])}">${escHtml(h || `Col ${idx + 1}`)}</th>`
    )).join('');

    const bodyRows = previewRows.map(row => `
      <tr>
        ${row.map((cell, idx) => {
          const isNum = cell !== '' && Number.isFinite(Number(cell));
          return `<td class="${colClass(mapping[idx])}${isNum ? ' num-cell' : ''}">${escHtml(cell)}</td>`;
        }).join('')}
      </tr>
    `).join('');

    table.innerHTML = `<thead><tr>${roleRow}</tr><tr>${headerRow}</tr></thead><tbody>${bodyRows}</tbody>`;
  }

  const built = buildConfigsFromTable(inspected, {
    mapping,
    hasHeader,
    scale,
    codingFactors: mapperCodingFactors(),
    collapseReplicates
  });

  if (summary) {
    if (built.rows.length === 0) {
      summary.className = 'mapper-summary is-error';
      summary.textContent = 'No valid runs ready — assign at least one factor column (A–E) above.';
    } else {
      summary.className = 'mapper-summary';
      const parts = [`Ready: ${built.rows.length} run${built.rows.length === 1 ? '' : 's'}`];
      if (scale === 'coded') {
        const winLabel = windowKey === 'custom' ? 'Custom' : (CODING_WINDOWS[windowKey]?.label ?? windowKey);
        parts.push(`Coded (−1/+1) → ${winLabel}`);
      } else {
        parts.push('Actual units');
      }
      if (built.collapsed) parts.push(`${built.collapsed} replicate row${built.collapsed === 1 ? '' : 's'} collapsed`);
      if (built.skipped) parts.push(`${built.skipped} skipped`);
      if (built.clamped) parts.push(`${built.clamped} clamped to physical bounds`);
      if (built.unmappedKeys.length > 0) {
        const centreMap = Object.fromEntries(mapperCodingFactors().map(f => [f.key, f]));
        const defaults = built.unmappedKeys.map(k => {
          const f = centreMap[k];
          const val = scale === 'coded' && f
            ? (f.low + f.high) / 2
            : (inspected.isCourseCsv && (k === 'armHole' || k === 'pinElevation')
                ? (k === 'armHole' ? 3 : 2.25)
                : FACTOR_BOUNDS[k].default);
          return `${f?.letter ?? k}=${formatCompactNum(val, 2)}`;
        }).join(', ');
        parts.push(`unmapped ${defaults}`);
      }
      summary.textContent = parts.join(' · ');
    }
  }

  const canApply = built.rows.length > 0;
  if (repBtn) {
    repBtn.disabled = !canApply;
    repBtn.textContent = canApply ? `Replace Table (${built.rows.length})` : 'Replace Design Table';
  }
  if (appBtn) {
    appBtn.disabled = !canApply;
    appBtn.textContent = canApply ? `Append Rows (${built.rows.length})` : 'Append Rows';
  }
}

function commitImportMapper(mode) {
  if (!mapperState) return;
  const { inspected, mapping, hasHeader, scale, windowKey, collapseReplicates, sourceLabel } = mapperState;
  const built = buildConfigsFromTable(inspected, {
    mapping,
    hasHeader,
    scale,
    codingFactors: mapperCodingFactors(),
    collapseReplicates
  });
  if (built.rows.length === 0) {
    setStatus('Nothing imported - assign at least one factor column (A–E).', 'error');
    return;
  }

  if (scale === 'coded' && windowKey !== 'custom' && CODING_WINDOWS[windowKey]) {
    setCodingWindow(windowKey);
  }

  const ok = applyImportedConfigs(built, { mode, sourceLabel });
  if (ok) closeImportMapper();
}

async function handleCsvFileImport(e) {
  const input = e.target;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    openImportMapper(text, file.name);
    setStatus(`Previewing ${file.name} — verify column mapping and units, then click Replace or Append.`, 'info');
  } catch {
    setStatus(`Could not read ${file.name}.`, 'error');
  } finally {
    input.value = '';
  }
}

function handleGlobalStep1Paste(e) {
  if (document.getElementById('step-1')?.classList.contains('collapsed')) return;
  if (e.target === document.getElementById('paste-textarea')) return;
  if (e.target?.closest?.('#factors-diagram-panel, #step-2, #step-3, #step-4, #step-5')) return;

  const pasteData = e.clipboardData?.getData('text');
  if (!pasteData || !/[\r\n\t,;]/.test(pasteData)) return;

  e.preventDefault();
  openImportMapper(pasteData, 'clipboard');
  setStatus('Opened Column Mapper for pasted data — verify columns and click Replace or Append.', 'info');
}

const INPUT_SELECTORS = {
  pullBackAngle: '.inp-pull',
  stopAngle: '.inp-stop',
  bungeePosition: '.inp-bungee',
  armHole: '.inp-arm',
  pinElevation: '.inp-pin'
};

function readConfigs({ silent = false } = {}) {
  const rows = [...document.querySelectorAll('#config-tbody tr')];
  const configs = [];
  let invalid = 0;
  let clamped = 0;

  for (const tr of rows) {
    tr.classList.remove('row-error');
    const raw = {};
    const inputs = {};
    for (const [key, sel] of Object.entries(INPUT_SELECTORS)) {
      inputs[key] = tr.querySelector(sel);
      raw[key] = parseFloat(inputs[key].value);
    }

    if (Object.values(raw).some(v => !Number.isFinite(v))) {
      tr.classList.add('row-error');
      invalid++;
      continue;
    }

    const actualValues = step1Mode === 'coded'
      ? decode(codingLevels.map(f => raw[f.key]), codingLevels)
      : raw;

    const config = { id: tr.dataset.id };
    for (const f of codingLevels) {
      const b = FACTOR_BOUNDS[f.key];
      const value = actualValues[f.key];
      const bounded = clamp(value, b.min, b.max);
      if (Math.abs(bounded - value) > 1e-9) {
        clamped++;
        if (!silent && step1Mode === 'actual') inputs[f.key].value = String(bounded);
      }
      config[f.key] = bounded;
    }
    configs.push(config);
  }

  if (invalid) {
    if (!silent) {
      setStatus(`${invalid} row${invalid === 1 ? ' has' : 's have'} a missing or non-numeric value. Highlighted rows were not run.`, 'error');
    }
    return null;
  }

  configs.clampedCount = clamped;
  if (clamped && !silent) {
    setStatus(`${clamped} value${clamped === 1 ? ' was' : 's were'} outside its physical range and has been clamped.`, 'warning');
  }

  return configs;
}

/* ---------------------------------------------------------- Step 2: Execute */

function runBatch() {
  cancelIfAnimating();

  const configs = readConfigs();
  if (!configs) return;
  if (configs.length === 0) {
    setStatus('Add at least one configuration in Step 1 before running.', 'error');
    return;
  }

  const seedRaw = document.getElementById('seed-input')?.value.trim() ?? '';
  if (seedRaw !== '') {
    const parsedSeed = Number(seedRaw);
    if (!Number.isFinite(parsedSeed)) {
      setStatus('Seed must be a number (or leave blank for random).', 'error');
      return;
    }
    activeSeed = parsedSeed;
    rng = makeRng(activeSeed);
  } else {
    activeSeed = null;
    rng = Math.random;
  }

  const repInput = document.getElementById('replicates-input');
  const replicates = clamp(parseInt(repInput?.value, 10) || 1, 1, 30);
  if (repInput) repInput.value = replicates;

  const launchBtn = document.getElementById('launch-btn');
  launchBtn.disabled = true;
  arenaBatch = null;
  batchSeq++;
  analysisCleared = false;

  const noiseScale = selectedNoiseScale();
  const shots = [];
  let duds = 0;

  configs.forEach((config, idx) => {
    const launch = calculateLaunch(
      config.pullBackAngle, config.stopAngle, config.bungeePosition,
      config.armHole, config.pinElevation
    );
    if (!launch.valid) duds++;
    const sigma = predictSigma(config, noiseScale);

    for (let rep = 1; rep <= replicates; rep++) {
      // Always draw, even for a dud, to keep seeded data sets reproducible.
      const sim = simulateShot(config, rng, noiseScale);
      const distance = sim.distance;
      const shotLaunch = launch.valid ? launch : (sim.launch?.valid ? sim.launch : launch);

      shots.push({
        batch: batchSeq,
        rep,
        config,
        launch: shotLaunch,
        sigma,
        noiseScale,
        distance,
        color: RUN_COLORS[idx % RUN_COLORS.length],
        rangeScale: shotLaunch.distance > shotLaunch.releaseX
          ? (distance - shotLaunch.releaseX) / (shotLaunch.distance - shotLaunch.releaseX)
          : 1,
        trail: []
      });
    }
  });

  if (collectedShots.length === 0) {
    executedDesignMeta = loadedDesignMeta ? { ...loadedDesignMeta } : null;
  } else if (JSON.stringify(loadedDesignMeta) !== JSON.stringify(executedDesignMeta)) {
    executedDesignMeta = null;
  }
  collectedShots.push(...shots);
  const frag = document.createDocumentFragment();
  shots.forEach(shot => frag.appendChild(createResultRow(shot)));
  document.getElementById('results-tbody').appendChild(frag);

  updateResultsCount();
  refreshSummary();
  if (!document.getElementById('step-3')?.classList.contains('collapsed')) {
    refreshAnalysis();
  }
  updateStepSummaries();

  const clampNote = configs.clampedCount > 0
    ? ` ${configs.clampedCount} out-of-range value${configs.clampedCount === 1 ? ' was' : 's were'} clamped.`
    : '';
  const seedNote = activeSeed === null ? '' : ` Seed ${activeSeed}.`;
  const noiseNote = noiseScale === DEFAULT_NOISE_SCALE
    ? ''
    : noiseScale === 0
      ? ' Noise is off, so every replicate is identical.'
      : ` Noise ${noiseScale}x.`;
  const message = duds
    ? `Fired ${shots.length} shot${shots.length === 1 ? '' : 's'}. ${duds} configuration${duds === 1 ? '' : 's'} did not launch - check that pull-back clears the effective stop angle.${clampNote}${seedNote}${noiseNote}`
    : `Fired ${shots.length} shot${shots.length === 1 ? '' : 's'} across ${configs.length} configuration${configs.length === 1 ? '' : 's'}.${clampNote}${seedNote}${noiseNote}`;
  setStatus(message, duds ? 'error' : (configs.clampedCount > 0 ? 'warning' : 'success'));

  const skipAnim = Boolean(document.getElementById('skip-anim-input')?.checked);
  if (skipAnim) {
    showBatchInstant(shots, () => { launchBtn.disabled = false; });
  } else {
    animateShots(shots, () => { launchBtn.disabled = false; });
  }
}

function createResultRow(shot) {
  const c = shot.config;
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td>
      <span class="color-dot" style="background-color:${shot.color}"></span>
      <strong>#${escHtml(c.id)}</strong><span class="rep-tag">b${shot.batch}·r${shot.rep}</span>
    </td>
    <td>${formatCompactNum(c.pullBackAngle, 2)}&deg;</td>
    <td>${formatCompactNum(c.stopAngle, 2)}&deg;</td>
    <td>${formatCompactNum(c.bungeePosition, 2)}</td>
    <td>${formatCompactNum(c.armHole, 2)}</td>
    <td>${formatCompactNum(c.pinElevation, 2)}</td>
    <td class="result-dist">${shot.distance.toFixed(2)} m</td>
    <td class="result-var">&plusmn; ${shot.sigma.toFixed(3)} m</td>
    <td>${shot.launch.releaseVelocity.toFixed(1)} m/s</td>
  `;
  return tr;
}

function pickAnimatedShots(live) {
  if (live.length <= MAX_ANIMATED_SHOTS) return live;
  const seen = new Set();
  return live.filter(s => {
    const key = `${s.batch}|${s.config?.id ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function showBatchInstant(shots, onComplete) {
  const live = shots.filter(s => s.distance > 0);
  const animated = pickAnimatedShots(live);
  if (animated.length === 0) {
    showPreview();
    onComplete();
    return;
  }
  const stopAngle = shots.reduce((sum, s) => sum + s.launch.effectiveStopAngle, 0) / shots.length;
  const armHole = shots[0]?.config.armHole ?? 3;
  arenaBatch = { shots: animated, stopAngle, armHole };
  redrawArena();
  onComplete();
}

function animateShots(shots, onComplete) {
  const live = shots.filter(s => s.distance > 0);
  const animated = pickAnimatedShots(live);

  const stopAngle = shots.length
    ? shots.reduce((sum, s) => sum + s.launch.effectiveStopAngle, 0) / shots.length
    : 105;
  const armHole = shots[0]?.config.armHole ?? 3;

  if (animated.length === 0) {
    showPreview();
    onComplete();
    return;
  }

  const batch = { shots: animated, stopAngle, armHole };
  const targetM = selectedTarget();
  let finished = false;
  let rafId = null;

  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(watchdog);
    if (rafId !== null) cancelAnimationFrame(rafId);
    cancelActiveAnimation = null;
    arenaBatch = batch;
    redrawArena();
    onComplete();
  }

  function cancel() {
    if (finished) return;
    finished = true;
    clearTimeout(watchdog);
    if (rafId !== null) cancelAnimationFrame(rafId);
    cancelActiveAnimation = null;
    onComplete();
  }

  cancelActiveAnimation = cancel;

  renderer.fitToRange(
    Math.max(1, targetM ?? 0, ...animated.map(s => s.distance)),
    Math.max(1, ...animated.map(s => apexHeight(s.launch)))
  );
  const stacks = computeMarkerStacks(animated);

  const startAngle = Math.max(...animated.map(s => s.config.pullBackAngle));
  const flightMs = Math.max(...animated.map(s => s.launch.flightTime)) * 1000 * FLIGHT_TIME_SCALE;
  const watchdog = setTimeout(finish, SWING_MS + flightMs + 1500);

  let startTime = null;

  function frame(timestamp) {
    if (finished) return;
    if (startTime === null) startTime = timestamp;
    const elapsed = timestamp - startTime;

    renderer.clear();
    renderer.drawTargetMarker(targetM);
    renderer.drawBase(stopAngle);

    if (elapsed < SWING_MS) {
      const progress = (elapsed / SWING_MS) ** 2.5;
      renderer.drawArm(startAngle - (startAngle - stopAngle) * progress, armHole, true);
      rafId = requestAnimationFrame(frame);
      return;
    }

    renderer.drawArm(stopAngle, armHole, false);

    const simTime = (elapsed - SWING_MS) / (1000 * FLIGHT_TIME_SCALE);
    let allLanded = true;

    animated.forEach((shot, i) => {
      const landed = simTime >= shot.launch.flightTime;
      const point = trajectoryAt(shot.launch, landed ? shot.launch.flightTime : simTime, shot.rangeScale);

      shot.trail.push(point);
      renderer.drawTrajectory(shot.trail, shot.color);
      renderer.drawProjectile(point.x, point.y, shot.color);

      if (landed) {
        renderer.drawLandingMarker(shot.distance, `#${shot.config.id}`, shot.color, stacks[i]);
      } else {
        allLanded = false;
      }
    });

    if (allLanded) finish();
    else rafId = requestAnimationFrame(frame);
  }

  rafId = requestAnimationFrame(frame);
}

/* ----------------------------------------------------- results summary tabs */

function setResultsTab(tab) {
  const isSummary = tab === 'summary';
  document.getElementById('tab-raw-btn')?.classList.toggle('active', !isSummary);
  document.getElementById('tab-summary-btn')?.classList.toggle('active', isSummary);
  document.getElementById('tab-raw-btn')?.setAttribute('aria-selected', String(!isSummary));
  document.getElementById('tab-summary-btn')?.setAttribute('aria-selected', String(isSummary));
  document.getElementById('raw-table-wrap')?.classList.toggle('hidden', isSummary);
  document.getElementById('summary-table-wrap')?.classList.toggle('hidden', !isSummary);
  document.getElementById('copy-summary-btn')?.classList.toggle('hidden', !isSummary);
  if (isSummary) refreshSummary();
}

function updateResultsCount() {
  const badge = document.getElementById('results-count');
  if (!badge) return;
  const cfgCount = summarizeByConfig(collectedShots).length;
  badge.textContent = collectedShots.length === 0
    ? '0 shots'
    : `${collectedShots.length} shot${collectedShots.length === 1 ? '' : 's'} · ${cfgCount} config${cfgCount === 1 ? '' : 's'}`;
}

function refreshSummary() {
  const tbody = document.getElementById('summary-tbody');
  const targetCol = document.getElementById('summary-target-col');
  if (!tbody) return;

  const target = selectedTarget();
  const hasTarget = target !== null;
  targetCol?.classList.toggle('hidden', !hasTarget);

  const rows = summarizeByConfig(collectedShots, target);
  tbody.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const r of rows) {
    const tr = document.createElement('tr');
    const idText = r.ids.length ? r.ids.map(id => `#${id}`).join(', ') : '—';
    const deltaCell = hasTarget
      ? `<td class="${Math.abs(r.targetError) < 0.25 ? 'delta-good' : 'delta-warn'}">${r.targetError >= 0 ? '+' : ''}${r.targetError.toFixed(3)} m</td>`
      : '';
    tr.innerHTML = `
      <td><span class="color-dot" style="background-color:${r.color}"></span><strong>${escHtml(idText)}</strong></td>
      <td>${formatCompactNum(r.settings.pullBackAngle, 2)}&deg;</td>
      <td>${formatCompactNum(r.settings.stopAngle, 2)}&deg;</td>
      <td>${formatCompactNum(r.settings.bungeePosition, 2)}</td>
      <td>${formatCompactNum(r.settings.armHole, 2)}</td>
      <td>${formatCompactNum(r.settings.pinElevation, 2)}</td>
      <td>${r.n}</td>
      <td class="result-dist">${r.mean.toFixed(3)} m</td>
      <td>${r.sd === null ? '—' : `${r.sd.toFixed(4)} m`}</td>
      <td>${r.cv === null ? '—' : `${r.cv.toFixed(2)}%`}</td>
      <td class="result-var">&plusmn; ${r.predictedSigma.toFixed(3)} m</td>
      ${deltaCell}
    `;
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

/* ---------------------------------------------------------- Step 3: Analyse */

function fmtF(value, decimals = 1) {
  if (value === Infinity) return '∞';
  return Number.isFinite(value) ? value.toFixed(decimals) : '—';
}

function refreshAnalysis() {
  const msgEl = document.getElementById('analysis-message');
  const diagEl = document.getElementById('analysis-diagnostics');
  const paretoEl = document.getElementById('analysis-pareto');
  const tableEl = document.getElementById('analysis-table-wrap');
  const notesEl = document.getElementById('analysis-notes');

  if (analysisCleared) return;

  const response = document.getElementById('analysis-response-select')?.value || 'mean';
  const order = document.getElementById('analysis-model-select')?.value || 'auto';

  const result = analyzeCollectedShots(collectedShots, {
    order,
    response,
    designMeta: executedDesignMeta
  });

  if (!result.ok) {
    msgEl.textContent = result.reason;
    msgEl.className = 'analysis-message warn';
    diagEl.classList.add('hidden');
    paretoEl.classList.add('hidden');
    tableEl.classList.add('hidden');
    notesEl.classList.add('hidden');
    return;
  }

  const parts = [];
  const respLabel = response === 'mean' ? 'Mean distance (m)' : 'Variation ln(s)';
  parts.push(`${respLabel} — fitted ${result.order} model on ${result.n} ${response === 'variation' ? 'replicated settings' : 'shots'} (${result.activeFactors.map(f => f.letter).join(', ')} active).`);
  if (result.aliasInfo?.type === 'regular') {
    parts.push(`Resolution ${result.aliasInfo.resolution}: I = ${result.aliasInfo.words.join(' = ')}.`);
  } else if (result.aliasInfo?.type === 'pb') {
    parts.push(`Plackett-Burman (non-regular): partial aliasing up to ±${result.aliasInfo.worstCorrelation.toFixed(2)}.`);
  }
  msgEl.textContent = parts.join(' ');
  msgEl.className = `analysis-message${result.saturated || result.aliasInfo?.resolution === 3 ? ' warn' : ''}`;

  const cards = [];
  if (result.saturated) {
    cards.push({ label: 'Residual df', value: '0 (Saturated)', sub: 'No F/p tests available', cls: 'alert' });
    if (result.lenth) {
      cards.push({ label: 'Lenth PSE', value: result.lenth.pse.toFixed(4), sub: `df = ${result.lenth.df.toFixed(2)}` });
      cards.push({ label: 'Lenth ME / SME', value: `${result.lenth.me.toFixed(3)} / ${result.lenth.sme.toFixed(3)}`, sub: 'α = 0.05 thresholds' });
    }
  } else {
    cards.push({ label: 'R² / Adj R²', value: `${result.rSquared.toFixed(4)}`, sub: `Adj R² = ${result.adjustedRSquared.toFixed(4)}`, cls: result.rSquared > 0.9 ? 'good' : '' });
    cards.push({ label: 'Residual SD', value: `${result.residualSd.toFixed(4)}`, sub: `${result.residualDf} residual df` });
    cards.push({ label: 'Model F / p', value: fmtF(result.modelF, 1), sub: `p = ${fmtP(result.modelPValue)}` });
  }
  if (result.lackOfFit) {
    const sig = result.lackOfFit.pValue < 0.05;
    cards.push({
      label: 'Lack of Fit',
      value: `F = ${fmtF(result.lackOfFit.fStatistic, 2)}`,
      sub: `(${result.lackOfFit.lackOfFitDf}, ${result.lackOfFit.pureErrorDf}) df · p = ${fmtP(result.lackOfFit.pValue)}`,
      cls: sig ? 'alert' : 'good'
    });
  }
  if (result.curvature) {
    const sig = result.curvature.pValue < 0.05;
    cards.push({
      label: 'Curvature',
      value: `F = ${fmtF(result.curvature.fStatistic, 2)}`,
      sub: `p = ${fmtP(result.curvature.pValue)} · Δ = ${result.curvature.difference.toFixed(3)} m`,
      cls: sig ? 'alert' : 'good'
    });
  }
  diagEl.innerHTML = cards.map(c => `
    <div class="diag-card ${c.cls ?? ''}">
      <div class="diag-label">${escHtml(c.label)}</div>
      <div class="diag-value">${escHtml(c.value)}</div>
      <div class="diag-sub">${escHtml(c.sub)}</div>
    </div>
  `).join('');
  diagEl.classList.remove('hidden');

  const sorted = [...result.terms].sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect));
  const maxRef = result.saturated && result.lenth ? Math.max(result.lenth.me, result.lenth.sme) : 0;
  const maxEffect = Math.max(1e-9, maxRef, ...sorted.map(t => Math.abs(t.effect)));

  const refLines = result.saturated && result.lenth
    ? `<div class="pareto-ref" style="left:${Math.min(100, (result.lenth.me / maxEffect) * 100)}%" title="Lenth ME = ${result.lenth.me.toFixed(3)}"></div>
       <div class="pareto-ref sme" style="left:${Math.min(100, (result.lenth.sme / maxEffect) * 100)}%" title="Lenth SME = ${result.lenth.sme.toFixed(3)}"></div>`
    : '';

  paretoEl.innerHTML = `
    <h3>Pareto of Effects (coded −1 to +1)</h3>
    <div class="pareto-list">
      ${sorted.map(t => {
        const pct = Math.min(100, (Math.abs(t.effect) / maxEffect) * 100);
        const isSig = result.saturated ? t.active : t.pValue < 0.05;
        return `
          <div class="pareto-row">
            <span class="pareto-label">${escHtml(t.label)}</span>
            <div class="pareto-track">
              <div class="pareto-bar ${t.effect >= 0 ? 'pos' : 'neg'} ${isSig ? 'sig' : ''}" style="width:${pct}%"></div>
              ${refLines}
            </div>
            <span class="pareto-val">${t.effect >= 0 ? '+' : ''}${t.effect.toFixed(3)}</span>
          </div>
        `;
      }).join('')}
    </div>
    <div class="pareto-legend">
      <span class="pareto-legend-item"><span class="pareto-swatch pos" aria-hidden="true"></span>Positive effect</span>
      <span class="pareto-legend-item"><span class="pareto-swatch neg" aria-hidden="true"></span>Negative effect</span>
      ${result.saturated
        ? (result.lenth
            ? '<span>Lines: amber = Lenth ME, red = Lenth SME</span>'
            : '<span>Saturated fit (too few terms for Lenth PSE)</span>')
        : '<span>Highlighted bar: p &lt; 0.05</span>'}
    </div>
  `;
  paretoEl.classList.remove('hidden');

  const hasAliases = sorted.some(t => t.aliases && t.aliases.length > 0);
  tableEl.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Term</th>
          <th>Effect</th>
          <th>Coef</th>
          <th>SS</th>
          ${result.saturated ? '<th>Lenth Call</th>' : '<th>F</th><th>p-value</th>'}
          <th>% Contrib</th>
          ${hasAliases ? '<th>Aliased with</th>' : ''}
        </tr>
      </thead>
      <tbody>
        ${sorted.map(t => {
          const aliasText = t.aliases?.length ? escHtml(t.aliases.slice(0, 4).join(', ')) : '—';
          const callBadge = t.clear
            ? '<span class="sig-badge active">Active (&gt; SME)</span>'
            : t.active
              ? '<span class="sig-badge candidate">Candidate (&gt; ME)</span>'
              : '<span class="sig-badge inert">—</span>';
          return `
            <tr>
              <td><strong>${escHtml(t.label)}</strong></td>
              <td>${t.effect.toFixed(3)}</td>
              <td>${t.coefficient.toFixed(3)}</td>
              <td>${t.sumSquares.toFixed(2)}</td>
              ${result.saturated
                ? `<td>${callBadge}</td>`
                : `<td>${fmtF(t.fStatistic, 1)}</td><td>${fmtP(t.pValue)}</td>`}
              <td>${t.percentContribution.toFixed(2)}%</td>
              ${hasAliases ? `<td><small>${aliasText}</small></td>` : ''}
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;
  tableEl.classList.remove('hidden');

  const noteItems = [...result.notes];
  const fixedEntries = Object.entries(result.fixedFactors);
  if (fixedEntries.length) {
    noteItems.push(`Held constant: ${fixedEntries.map(([k, v]) => `${k} = ${v}`).join(', ')}.`);
  }
  if (noteItems.length) {
    notesEl.innerHTML = noteItems.map(n => `<li>${escHtml(n)}</li>`).join('');
    notesEl.classList.remove('hidden');
  } else {
    notesEl.classList.add('hidden');
  }
}

/* ------------------------------------------- Step 4: Multi-target Optimise */

function addOptTargetsFromInput() {
  const input = document.getElementById('opt-add-target-input');
  const raw = input?.value.trim() ?? '';

  if (raw === '') {
    const last = optRows.at(-1)?.target;
    const nextTarget = Number.isFinite(last) ? Number((last + 2).toFixed(1)) : 10;
    optRows.push({ target: nextTarget, result: null });
    renderOptTable();
    updateStepSummaries();
    return;
  }

  const parsed = raw
    .split(/[\s,;]+/)
    .map(Number)
    .filter(n => Number.isFinite(n) && n > 0);

  if (parsed.length === 0) {
    setStatus('Enter one or more positive target distances (e.g. 8, 10, 12).', 'error');
    return;
  }

  for (const t of parsed) optRows.push({ target: t, result: null });
  input.value = '';
  renderOptTable();
  updateStepSummaries();
  setStatus(`Added ${parsed.length} target${parsed.length === 1 ? '' : 's'} to Step 4.`, 'info');
}

function handleOptTableInput(e) {
  const input = e.target.closest('.opt-row-target');
  if (!input) return;
  const tr = input.closest('tr');
  const idx = Number(tr?.dataset.idx);
  if (!Number.isInteger(idx) || !optRows[idx]) return;
  const val = parseFloat(input.value);
  optRows[idx].target = Number.isFinite(val) ? val : NaN;
  optRows[idx].result = null;
  if (tr) {
    tr.classList.remove('opt-row-error');
    while (tr.cells.length > 2) tr.deleteCell(1);
    const removeCell = tr.cells[1];
    for (let i = 0; i < 7; i++) {
      const td = document.createElement('td');
      td.textContent = '—';
      tr.insertBefore(td, removeCell);
    }
  }
  updateStepSummaries();
}

function handleOptTableClick(e) {
  const btn = e.target.closest('.btn-remove-opt-row');
  if (!btn) return;
  const idx = Number(btn.closest('tr')?.dataset.idx);
  if (!Number.isInteger(idx)) return;
  optRows.splice(idx, 1);
  renderOptTable();
  updateStepSummaries();
}

function renderOptTable() {
  const tbody = document.getElementById('opt-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  const frag = document.createDocumentFragment();
  optRows.forEach((row, idx) => {
    const tr = document.createElement('tr');
    tr.dataset.idx = idx;
    const r = row.result;

    const targetCell = `<td><input type="number" class="opt-row-target" step="0.5" min="0.5" max="50" value="${Number.isFinite(row.target) ? row.target : ''}" aria-label="Target distance"></td>`;
    const removeCell = `<td><button class="btn delete btn-sm btn-remove-opt-row" type="button">Remove</button></td>`;

    if (!r) {
      tr.innerHTML = `
        ${targetCell}
        <td>—</td><td>—</td><td>—</td><td>—</td><td>—</td>
        <td>—</td><td>—</td>
        ${removeCell}
      `;
    } else if (!r.ok) {
      tr.classList.add('opt-row-error');
      tr.innerHTML = `
        ${targetCell}
        <td colspan="7" class="opt-warn-text">${escHtml(r.reason)}</td>
        ${removeCell}
      `;
    } else {
      const s = r.selected.settings;
      const reachBadge = r.reachable
        ? ''
        : ' <span class="opt-warn-text" title="Outside fitted cube">(edge)</span>';
      const sdCell = r.selected.predictedSpread !== null
        ? `${r.selected.predictedSpread.toFixed(4)} m${r.strategy === 'robust' && r.spreadReductionPct !== null
            ? `<span class="spread-drop">-${r.spreadReductionPct.toFixed(1)}% vs fragile</span>`
            : ''}`
        : '—';
      tr.innerHTML = `
        ${targetCell}
        <td>${s.pullBackAngle.toFixed(1)}&deg;</td>
        <td>${s.stopAngle.toFixed(1)}&deg;</td>
        <td>${s.bungeePosition.toFixed(2)}</td>
        <td>${s.armHole.toFixed(2)}</td>
        <td>${s.pinElevation.toFixed(2)}</td>
        <td class="result-dist">${r.selected.predictedMean.toFixed(3)} m${reachBadge}</td>
        <td>${sdCell}</td>
        ${removeCell}
      `;
    }
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

function runMultiTargetOptimiser() {
  const msgEl = document.getElementById('opt-message');
  if (optRows.length === 0) {
    msgEl.textContent = 'Add at least one target distance row first.';
    msgEl.className = 'analysis-message warn';
    return false;
  }

  const targets = optRows.map(r => Number(r.target));
  if (targets.some(t => !Number.isFinite(t) || t <= 0)) {
    msgEl.textContent = 'Every target distance must be a positive number.';
    msgEl.className = 'analysis-message error';
    setStatus('Fix invalid target distances in Step 4.', 'error');
    return false;
  }

  const order = document.getElementById('analysis-model-select')?.value || 'auto';
  const meanAnalysis = analyzeCollectedShots(collectedShots, {
    order, response: 'mean', designMeta: executedDesignMeta
  });
  if (!meanAnalysis.ok || typeof meanAnalysis.predict !== 'function') {
    msgEl.textContent = meanAnalysis.ok
      ? 'Need a non-saturated mean distance model before optimising (run replicates in Step 2 or pick a smaller model in Step 3).'
      : meanAnalysis.reason;
    msgEl.className = 'analysis-message warn';
    return false;
  }

  const variationAnalysis = analyzeCollectedShots(collectedShots, {
    order: 'auto', response: 'variation', designMeta: executedDesignMeta
  });
  const strategy = document.getElementById('opt-strategy-select')?.value || 'robust';
  const results = optimizeMultipleTargets(meanAnalysis, variationAnalysis, targets, { strategy });

  results.forEach((res, i) => { optRows[i].result = res; });
  renderOptTable();
  updateStepSummaries();

  const unreachable = results.filter(r => r.ok && !r.reachable).length;
  const hasSpread = results.some(r => r.hasSpreadModel);
  const stratLabel = strategy === 'fragile' ? 'least repeatable (fragile)' : 'most repeatable (robust)';

  if (!hasSpread) {
    msgEl.textContent = `Optimised ${results.length} target${results.length === 1 ? '' : 's'} using the ${meanAnalysis.order} mean model only (no variation model — requires ≥ 2 replicates per setting with non-zero noise).${unreachable ? ` ${unreachable} target(s) hit the cube edge.` : ''}`;
    msgEl.className = 'analysis-message warn';
  } else {
    msgEl.textContent = `Optimised ${results.length} target${results.length === 1 ? '' : 's'} for ${stratLabel} settings using ${meanAnalysis.order} mean + ${variationAnalysis.order} ln(s) models.${unreachable ? ` ${unreachable} target(s) hit the cube edge.` : ''}`;
    msgEl.className = `analysis-message${unreachable ? ' warn' : ''}`;
  }

  setStatus(`Optimised ${results.length} target${results.length === 1 ? '' : 's'} in Step 4.`, unreachable ? 'warning' : 'success');
  return true;
}

function sendOptimisedToConfirm() {
  if (optRows.length > 0 && optRows.some(r => !r.result)) {
    if (!runMultiTargetOptimiser()) return;
  }
  const valid = optRows.filter(r => r.result?.ok);
  if (valid.length === 0) return;

  confirmRows = valid.map(row => {
    const sol = row.result.selected;
    const s = sol.settings;
    return {
      target: Number(row.target),
      settings: {
        pullBackAngle: Number(s.pullBackAngle.toFixed(1)),
        stopAngle: Number(s.stopAngle.toFixed(1)),
        bungeePosition: Number(s.bungeePosition.toFixed(2)),
        armHole: Number(s.armHole.toFixed(2)),
        pinElevation: Number(s.pinElevation.toFixed(2))
      },
      predictedMean: sol.predictedMean,
      predictedSpread: sol.predictedSpread,
      confirmation: null
    };
  });

  const banner = document.getElementById('confirm-summary-banner');
  if (banner) banner.classList.add('hidden');
  renderConfirmTable();
  updateStepSummaries();
  openStep(5, { scroll: true });
  setStatus(`Sent ${confirmRows.length} target setting${confirmRows.length === 1 ? '' : 's'} to Step 5: Confirm.`, 'success');
}

/* --------------------------------------------- Step 5: Multi-target Confirm */

function addManualConfirmRow() {
  confirmRows.push({
    target: selectedTarget() ?? 10,
    settings: {
      pullBackAngle: FACTOR_BOUNDS.pullBackAngle.default,
      stopAngle: FACTOR_BOUNDS.stopAngle.default,
      bungeePosition: FACTOR_BOUNDS.bungeePosition.default,
      armHole: FACTOR_BOUNDS.armHole.default,
      pinElevation: FACTOR_BOUNDS.pinElevation.default
    },
    predictedMean: null,
    predictedSpread: null,
    confirmation: null
  });
  renderConfirmTable();
  updateStepSummaries();
}

function handleConfirmTableInput(e) {
  const input = e.target.closest('input[data-field]');
  if (!input) return;
  const tr = input.closest('tr');
  const idx = Number(tr?.dataset.idx);
  if (!Number.isInteger(idx) || !confirmRows[idx]) return;
  const field = input.dataset.field;
  const val = parseFloat(input.value);
  if (field === 'target') {
    confirmRows[idx].target = Number.isFinite(val) ? val : null;
  } else {
    confirmRows[idx].settings[field] = Number.isFinite(val) ? val : NaN;
    confirmRows[idx].predictedMean = null;
    confirmRows[idx].predictedSpread = null;
    if (tr?.cells[6]) tr.cells[6].textContent = '—';
  }
  confirmRows[idx].confirmation = null;
  if (tr) {
    if (tr.cells[7]) tr.cells[7].textContent = '—';
    if (tr.cells[8]) tr.cells[8].textContent = '—';
    if (tr.cells[9]) tr.cells[9].textContent = '—';
  }
  updateStepSummaries();
}

function handleConfirmTableClick(e) {
  const btn = e.target.closest('.btn-remove-confirm-row');
  if (!btn) return;
  const idx = Number(btn.closest('tr')?.dataset.idx);
  if (!Number.isInteger(idx)) return;
  confirmRows.splice(idx, 1);
  renderConfirmTable();
  updateStepSummaries();
}

function renderConfirmTable() {
  const tbody = document.getElementById('confirm-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  const numInput = (field, val, attrs, label) =>
    `<input type="number" data-field="${field}" ${attrs} value="${Number.isFinite(val) ? val : ''}" aria-label="${label}">`;

  const frag = document.createDocumentFragment();
  confirmRows.forEach((row, idx) => {
    const tr = document.createElement('tr');
    tr.dataset.idx = idx;
    const s = row.settings;
    const c = row.confirmation;

    let obsMean = '—';
    let obsSd = '—';
    let statusCell = '—';

    if (c) {
      if (!c.valid) {
        obsMean = '0.000 m';
        obsSd = '—';
        statusCell = '<span class="sig-badge confirm-dud">Dud launch</span>';
      } else {
        obsMean = c.halfWidth95 !== null
          ? `${c.observedMean.toFixed(3)} ± ${c.halfWidth95.toFixed(3)} m`
          : `${c.observedMean.toFixed(3)} m`;
        obsSd = c.observedSd !== null
          ? `${c.observedSd.toFixed(4)} m (${c.cv !== null ? c.cv.toFixed(2) : '—'}%)`
          : '—';

        if (c.targetBias !== null) {
          const hit = c.targetInCi === true || Math.abs(c.targetBias) <= 0.1;
          const sign = c.targetBias >= 0 ? '+' : '';
          statusCell = hit
            ? `<span class="sig-badge confirm-pass">✓ Hit (${sign}${c.targetBias.toFixed(3)} m)</span>`
            : `<span class="sig-badge confirm-miss">Δ ${sign}${c.targetBias.toFixed(3)} m</span>`;
        } else {
          statusCell = '<span class="sig-badge active">Done</span>';
        }
      }
    }

    tr.innerHTML = `
      <td>${numInput('target', row.target, 'step="0.5" min="0.5" max="50"', 'Target')}</td>
      <td>${numInput('pullBackAngle', s.pullBackAngle, `step="any" min="${FACTOR_BOUNDS.pullBackAngle.min}" max="${FACTOR_BOUNDS.pullBackAngle.max}"`, 'Pull-back')}</td>
      <td>${numInput('stopAngle', s.stopAngle, `step="any" min="${FACTOR_BOUNDS.stopAngle.min}" max="${FACTOR_BOUNDS.stopAngle.max}"`, 'Stop')}</td>
      <td>${numInput('bungeePosition', s.bungeePosition, `step="any" min="${FACTOR_BOUNDS.bungeePosition.min}" max="${FACTOR_BOUNDS.bungeePosition.max}"`, 'Bungee')}</td>
      <td>${numInput('armHole', s.armHole, `step="any" min="${FACTOR_BOUNDS.armHole.min}" max="${FACTOR_BOUNDS.armHole.max}"`, 'Arm Hole')}</td>
      <td>${numInput('pinElevation', s.pinElevation, `step="any" min="${FACTOR_BOUNDS.pinElevation.min}" max="${FACTOR_BOUNDS.pinElevation.max}"`, 'Pin Elevation')}</td>
      <td>${row.predictedMean !== null ? `${row.predictedMean.toFixed(3)} m` : '—'}</td>
      <td class="result-dist">${obsMean}</td>
      <td>${obsSd}</td>
      <td>${statusCell}</td>
      <td><button class="btn delete btn-sm btn-remove-confirm-row" type="button">Remove</button></td>
    `;
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

function runConfirmationsUI() {
  if (confirmRows.length === 0) {
    setStatus('Add at least one row (or send targets from Step 4) before confirming.', 'error');
    return;
  }

  const repInput = document.getElementById('confirm-replicates-input');
  const replicates = clamp(parseInt(repInput?.value, 10) || 30, 1, 100);
  if (repInput) repInput.value = replicates;

  const seedRaw = document.getElementById('confirm-seed-input')?.value.trim() ?? '';
  let seed = null;
  if (seedRaw !== '') {
    const parsed = Number(seedRaw);
    if (!Number.isFinite(parsed)) {
      setStatus('Confirmation seed must be a number (or leave blank for random).', 'error');
      return;
    }
    seed = parsed;
  }

  // Validate and clamp factor settings in each confirmation row.
  let clamped = 0;
  for (const row of confirmRows) {
    for (const [key, b] of Object.entries(FACTOR_BOUNDS)) {
      const val = Number(row.settings[key]);
      if (!Number.isFinite(val)) {
        setStatus('Every confirmation row must have valid numeric settings.', 'error');
        return;
      }
      const bounded = clamp(val, b.min, b.max);
      if (bounded !== val) clamped++;
      row.settings[key] = bounded;
    }
  }

  const noiseScale = selectedNoiseScale();
  const results = runConfirmationBatch(confirmRows, { replicates, seed, noiseScale });
  results.forEach((c, i) => { confirmRows[i].confirmation = c; });

  renderConfirmTable();
  updateStepSummaries();

  const totalShots = confirmRows.length * replicates;
  const withTarget = results.filter(c => c.targetBias !== null && c.valid);
  const mae = withTarget.length
    ? withTarget.reduce((s, c) => s + Math.abs(c.targetBias), 0) / withTarget.length
    : null;
  const withSd = results.filter(c => c.observedSd !== null && c.valid);
  const avgSd = withSd.length
    ? withSd.reduce((s, c) => s + c.observedSd, 0) / withSd.length
    : null;

  const banner = document.getElementById('confirm-summary-banner');
  if (banner) {
    const bits = [`Confirmed ${results.length} target${results.length === 1 ? '' : 's'} (${totalShots} isolated shots at Noise ${noiseScale}x${seed !== null ? `, Seed ${seed}` : ''}).`];
    if (mae !== null) bits.push(`Mean |error vs target| = ${mae.toFixed(3)} m.`);
    if (avgSd !== null) bits.push(`Average observed SD = ${avgSd.toFixed(4)} m.`);
    bits.push('Step 2 DOE data was not modified.');
    banner.textContent = bits.join(' ');
    banner.className = 'analysis-message';
    banner.classList.remove('hidden');
  }

  const clampNote = clamped ? ` ${clamped} out-of-range value${clamped === 1 ? ' was' : 's were'} clamped.` : '';
  setStatus(`Confirmed ${results.length} target${results.length === 1 ? '' : 's'} (${totalShots} shots).${clampNote}`, clamped ? 'warning' : 'success');
}

const CONFIRM_HEADERS = [
  'Target_m', 'Pull_Angle_deg', 'Stop_Angle_deg', 'Bungee_Pos', 'Arm_Hole', 'Pin_Elevation',
  'Pred_Mean_m', 'Pred_SD_m', 'n', 'Obs_Mean_m', 'CI95_HalfWidth_m', 'Obs_SD_m',
  'CV_pct', 'Target_Bias_m', 'Target_In_95CI'
];

function confirmExportRows() {
  return confirmRows
    .filter(r => r.confirmation)
    .map(r => {
      const s = r.settings;
      const c = r.confirmation;
      return [
        c.target ?? '', s.pullBackAngle, s.stopAngle, s.bungeePosition, s.armHole, s.pinElevation,
        r.predictedMean !== null ? r.predictedMean.toFixed(3) : '',
        r.predictedSpread !== null ? r.predictedSpread.toFixed(4) : '',
        c.n, c.observedMean.toFixed(3),
        c.halfWidth95 !== null ? c.halfWidth95.toFixed(3) : '',
        c.observedSd !== null ? c.observedSd.toFixed(4) : '',
        c.cv !== null ? c.cv.toFixed(2) : '',
        c.targetBias !== null ? c.targetBias.toFixed(3) : '',
        c.targetInCi === null ? '' : String(c.targetInCi)
      ];
    });
}

function exportConfirmationsToCSV() {
  const rows = confirmExportRows();
  if (rows.length === 0) {
    setStatus('No confirmation results to export - run Step 5 first.', 'error');
    return;
  }
  const csv = [CONFIRM_HEADERS.join(','), ...rows.map(r => r.join(','))].join('\n');
  downloadCsv(csv, `catapult_confirm_${new Date().toISOString().slice(0, 10)}.csv`);
  setStatus(`Exported ${rows.length} confirmation target rows to CSV.`, 'success');
}

async function copyConfirmationsToClipboard() {
  const rows = confirmExportRows();
  if (rows.length === 0) {
    setStatus('No confirmation results to copy - run Step 5 first.', 'error');
    return;
  }
  const tsv = [CONFIRM_HEADERS.join('\t'), ...rows.map(r => r.join('\t'))].join('\n');
  if (await copyToClipboard(tsv)) {
    setStatus(`Copied ${rows.length} confirmation rows (tab-separated) to the clipboard.`, 'success');
  } else {
    setStatus('This browser blocked clipboard access. Use Export CSV instead.', 'error');
  }
}

/* -------------------------------------------------------------- data export */

const EXPORT_HEADERS = [
  'Batch', 'Config_ID', 'Replicate', 'Noise_Scale',
  'Pull_Angle_deg', 'Stop_Angle_deg', 'Bungee_Pos', 'Arm_Hole', 'Pin_Elevation',
  'A_coded', 'B_coded', 'C_coded', 'D_coded', 'E_coded',
  'Distance_m', 'Predicted_Sigma_m', 'Release_Velocity_mps', 'Launch_Angle_deg'
];

function exportRows() {
  return collectedShots.map(s => {
    const coded = encode(s.config, codingLevels).map(v => formatCompactNum(v, 4));
    return [
      s.batch, s.config.id, s.rep, s.noiseScale,
      s.config.pullBackAngle, s.config.stopAngle, s.config.bungeePosition,
      s.config.armHole, s.config.pinElevation,
      ...coded,
      s.distance.toFixed(3), s.sigma.toFixed(3),
      s.launch.releaseVelocity.toFixed(2), s.launch.launchAngleDeg.toFixed(2)
    ];
  });
}

function downloadCsv(csv, filename) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportResultsToCSV() {
  if (collectedShots.length === 0) {
    setStatus('No results to export - run a batch in Step 2 first.', 'error');
    return;
  }
  const csv = [EXPORT_HEADERS.join(','), ...exportRows().map(r => r.join(','))].join('\n');
  downloadCsv(csv, `catapult_doe_${new Date().toISOString().slice(0, 10)}.csv`);
  setStatus(`Exported ${collectedShots.length} shots to CSV.`, 'success');
}

async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 1500))
      ]);
      return true;
    } catch {
      // Fall through to legacy path.
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, text.length);

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  textarea.remove();
  return copied;
}

async function copyResultsToClipboard() {
  if (collectedShots.length === 0) {
    setStatus('No results to copy - run a batch in Step 2 first.', 'error');
    return;
  }
  const tsv = [EXPORT_HEADERS.join('\t'), ...exportRows().map(r => r.join('\t'))].join('\n');
  setStatus('Copying...', 'info');
  if (await copyToClipboard(tsv)) {
    setStatus(`Copied ${collectedShots.length} shots (tab-separated) to the clipboard.`, 'success');
  } else {
    setStatus('This browser blocked clipboard access. Use Export CSV instead - it saves the same data as a file.', 'error');
  }
}

async function copySummaryToClipboard() {
  const target = selectedTarget();
  const rows = summarizeByConfig(collectedShots, target);
  if (rows.length === 0) {
    setStatus('No summary rows to copy - run a batch in Step 2 first.', 'error');
    return;
  }
  const headers = [
    'Config_IDs', 'Pull_Angle_deg', 'Stop_Angle_deg', 'Bungee_Pos',
    'Arm_Hole', 'Pin_Elevation', 'n', 'Mean_m', 'Observed_SD_m', 'CV_pct',
    'Predicted_Sigma_m', ...(target !== null ? ['Vs_Target_m'] : [])
  ];
  const lines = rows.map(r => [
    r.ids.join(' '), r.settings.pullBackAngle, r.settings.stopAngle,
    r.settings.bungeePosition, r.settings.armHole, r.settings.pinElevation,
    r.n, r.mean.toFixed(3), r.sd === null ? '' : r.sd.toFixed(4),
    r.cv === null ? '' : r.cv.toFixed(2), r.predictedSigma.toFixed(3),
    ...(target !== null ? [r.targetError.toFixed(3)] : [])
  ].join('\t'));

  if (await copyToClipboard([headers.join('\t'), ...lines].join('\n'))) {
    setStatus(`Copied ${rows.length} configuration summary rows (tab-separated) to the clipboard.`, 'success');
  } else {
    setStatus('This browser blocked clipboard access. Use Export CSV instead.', 'error');
  }
}
