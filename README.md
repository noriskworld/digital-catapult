# Digital Catapult Process Simulator

A high-fidelity, interactive web application simulating the non-linear physics and stochastic variation of a mechanical catapult. Designed for **Design of Experiments (DOE)**, **Statistical Process Control (SPC)**, and **Six Sigma Black Belt / Green Belt** training.

![Digital Catapult Simulation Banner](https://img.shields.io/badge/Vite-Vanilla_JS-646cff.svg)
![Physics-Validated](https://img.shields.io/badge/Physics-Validated_Kinematics-10b981.svg)

---

## 🎯 Overview

In quality engineering and industrial statistics, physical catapults are widely used as hands-on learning devices to teach:
- Full and Fractional Factorial Designs ($2^k$, $2^{k-p}$)
- Main effects and two-factor interactions
- Response Surface Methodology (RSM)
- Process capability and noise/variation reduction

The **Digital Catapult Process Simulator** replaces physical desktop catapults with an accessible, deterministic-yet-stochastic browser environment that models real angular acceleration, rubber band strain energy, and ballistic trajectories.

---

## ⚙️ The 5 Input Factors ($X$'s)

| Factor | Name | Valid Range | Physical Effect |
|---|---|---|---|
| **$X_1$** | **Pull-back Angle** | $90^\circ - 200^\circ$ | Arm loading angle ($90^\circ$ = vertical, $180^\circ$ = horizontal, $>180^\circ$ = downward). Dictates initial band elongation and stored energy. |
| **$X_2$** | **Stop Angle** | $90^\circ - 120^\circ$ | Angle at which the arm strikes the mechanical stop post, governing initial launch angle. |
| **$X_3$** | **Bungee Position** | $1.0 - 5.0$ | Spring tension rating ($k \approx 88\text{ N/m}$ to $200\text{ N/m}$). Increases energy stored per unit stretch. |
| **$X_4$** | **Arm Hole** | $1.0 - 5.0$ | Radial cup position along the arm ($0.6\text{m}$ to $1.0\text{m}$). Increases release radius ($v = \omega r$) while also increasing rotational inertia ($I$). |
| **$X_5$** | **Pin Elevation** | $1.0 - 5.0$ | Raises the physical stop pin, fine-tuning the effective stop angle: $\theta_{\text{eff}} = \theta_{\text{stop}} + 1.5 \times \text{pin}$. |

---

## 📊 The Responses ($Y$'s)

1. **Distance from Pivot ($m$):**
   - Ground impact point measured along the arena ruler from the pivot at $0\text{m}$. This is the response to analyse. Note that the cup sits *behind* the pivot at release whenever the effective stop angle exceeds $90^\circ$; the reported distance accounts for that offset, so the number always matches the landing flag on the ruler.
2. **Predicted $\sigma$ ($\pm m$):**
   - The model's estimate of shot-to-shot spread at these settings. It is a model output, not a measurement. To obtain a genuine variation response, fire several **replicates** and take the standard deviation of the observed distances.
3. **Release Velocity ($m/s$):**
   - Tangential speed of the ball as it separates from the cup.

---

## 🔬 Physics Model

The physics engine implements rotational mechanics and Newtonian kinematics:

### 1. Elastic Strain Energy
The rubber band is anchored to the forward frame at $(0.25, 0.35)$ and attaches to the arm at $0.4L$. As the arm swings from $\theta_{\text{pull}}$ down to $\theta_{\text{stop}}$, the energy transferred is:
$$E = \frac{1}{2} k \left( x_{\text{pull}}^2 - x_{\text{stop}}^2 \right)$$
where $x = \max(0, d_{\text{band}} - L_{\text{rest}})$.

### 2. Rotational Inertia & Release Speed
Accounting for the uniform arm ($M_{\text{arm}} = 0.25\text{ kg}$) and projectile ($m = 0.045\text{ kg}$):
$$I = \frac{1}{3} M_{\text{arm}} L^2 + m r_{\text{cup}}^2$$
$$\omega = \sqrt{\frac{2E}{I}}$$
$$v_0 = \omega \cdot r_{\text{cup}}$$

### 3. Ballistic Trajectory
With launch angle $\alpha = \theta_{\text{eff}} - 90^\circ$ and release height $h_0 = r_{\text{cup}} \sin(\theta_{\text{eff}})$:
$$t_{\text{flight}} = \frac{v_0 \sin\alpha + \sqrt{(v_0 \sin\alpha)^2 + 2 g h_0}}{g}$$
$$x(t) = x_{\text{cup}} + v_x t, \qquad y(t) = y_{\text{cup}} + (v_0 \sin\alpha) t - \frac{1}{2} g t^2$$

### 4. Random Effects
The machine is never set up twice in exactly the same state. Every shot perturbs the *physical* quantities — band stiffness ($2\%$), stop-angle rebound, cup radius ($4\text{ mm}$), operator pull-back error ($0.6^\circ$), ball mass ($1.5\%$) — and re-solves the mechanics, before adding tape-measure error ($4\text{ cm}$). Scatter in distance is therefore *emergent*: it depends on the settings rather than following an assumed formula.

All of these magnitudes are multiplied by the **noise scale** via Step 2's **Random Effects** control — continuously adjustable on a `0` to `1` scale (`0` = deterministic, `1` = full normal `1x` noise), plus `2x–5x` presets for Lab 6 power studies — so the whole experiment's signal-to-noise ratio can be dialled without touching the physics.

Crucially, the release-angle scatter is multiplied by $(1 + 0.055\,v_0)$: the arm rebounds off the stop less repeatably the harder it arrives. A flat, fast shot and a lofted, slow one can travel the same distance while scattering by different amounts — which is what makes minimising variation a genuinely separate problem from hitting a target.

### 5. Aerodynamic Loss
A lumped drag term is applied to the horizontal component, $v_x = v_0\cos\alpha / (1 + 0.02\,v_0)$, so that faster shots bleed proportionally more range. Because the loss lives in $v_x$ rather than being applied to the finished number, $x(t_{\text{flight}})$ reproduces the reported distance exactly — the drawn arc and the recorded response are the same trajectory.

---

## 🚀 Features

- **Live Ballistic Visualizer:** HTML5 Canvas rendering of the frame, swinging arm, stretching band, a graduated ground ruler, and projectile arcs sampled directly from the solved kinematics — the animation is the physics, not a decorative approximation.
- **Auto-Scaling Arena:** The tape scales horizontally to fit the longest shot and target in a batch (while fitting arc height comfortably inside the viewport), so results stay on screen from a 1 m dribble to a 30 m throw.
- **Replicates and seeding:** Fire 1–30 shots per configuration in a single batch. Results accumulate across batches until cleared. Set a seed to make a whole data set reproducible; leave it blank for fresh randomness.
- **Adjustable Random Effects (0–1 Scale & Presets):** Dial all 6 random effects continuously on a `0` to `1` slider/number scale (`0` = deterministic, `1` = full normal `1x` machine noise), or jump to high-noise presets (`2x`–`5x`) for Lab 6 power studies. The physics is unchanged — only the scatter around it — turning statistical power into something a class can watch happen.
- **Built-in DOE designs (Mode B):** Switch to *(B) Standard DOE Generator* to generate full factorials (`2²`–`2⁵`), fractional factorials (`2^(4-1) Res IV`, `2^(5-2) Res III`, `2^(5-1) Res V`), 12-run Plackett-Burman, Box-Behnken (`3F–5F`), and Central Composite Designs (`2F–5F`, with `5F` half-fraction) dynamically for whichever factors are checked — instant load with **no *Load* button**, inline *Centre pts* (`0–6`), inline *CCD α* (`Face-centered`, `Rotatable CCC`, `Max feasible uniform α`, `Inscribed CCI`), and live CCD headroom/overshoot teaching banners.
- **Simultaneous Multi-Run Animation & Instant Mode:** Run every configuration directly on the shared top-level **Catapult Studio** with unique tracer colors, collision-aware stacked landing flags, a Batch Telemetry HUD, an optional target distance line on the tape, and a one-click *✕ Exit Batch View* button (no duplicate Step 2 arena). Toggle *Instant* to skip flight animation during large sweeps (e.g., Lab 6).
- **5-Step Auto-Collapsing Workflow:** Navigate top-down through `1. Design → 2. Execute → 3. Analyse → 4. Optimise → 5. Confirm` via a sticky step bar directly beneath the standalone Catapult Studio. Each step has explicit *Expand / Collapse* and *Clear* buttons (clearing data/results without removing the step), *Expand All / Collapse All* in the top bar let you view every step in full detail at once (pausing *Auto-collapse*), collapsed headers display live summary readouts (e.g. `Quadratic · R² 0.9937`), and *↺ Clean Slate* resets everything back to Step 1.
- **Standalone Catapult Studio, Factor Checkboxes, Custom vs. Standard DOE & Strict Validation:** Sitting above the 5-step workflow is a single collapsible **interactive & animated 2.5D Catapult Studio** (`studio.js`) shared across exploration and Step 2 DOE batch execution — featuring draggable handles (`A–E`), live `Ŷ ± 2σ` trajectory and Gaussian bell curve, a watchable **5-stage launch animation** (load/stretch, motion-blur power swing, stop impact recoil & tangential `v₀ @ θ` vector, strobe flight trail & apex marker, damped bounces) with a **4-stage physics-chain HUD**, **`0.5× Slow-Mo` toggle**, **10× magnified tape-measure reading loupe**, **`−1 vs +1` comparison launches** for each factor `A–E`, **5-shot `Y` scatter burst**, automated **Demo Tour**, and **+ Add to Design**. Step 1 starts with an **editable Factors & DOE Levels table** with **`Include` checkboxes** (unchecked factors hold a constant physical value), dual-range bars, and a **`CCD-Ready (Headroom)`** window preset. Below it, a **Design source** switcher separates **(A) Custom DOE** (`Runs 1–256` resizing on `change`/`Enter` with inline shrink confirmation, `+ Add`, CSV, and Paste/Map with `a.1` Row 1 header verification, headerless column-count checks, and `a.2` strict validation with opt-in *Clamp* repair and dud-corner warnings) from **(B) Standard DOE Generator** (dynamic catalog by checked factor count, inline *Centre pts* and *CCD α*, no *Load* button).
- **DOE Response Tracking & Config Summary:** Raw shot-level responses side-by-side with a toggleable *Config Summary* view (`n`, observed mean, observed SD, CV%, predicted σ, and error vs. target).
- **In-App Analysis, Multi-Target Optimise & Isolated Confirm:** Step 3 renders Pareto effect bars, ANOVA / Lenth PSE tables, alias structure, curvature and lack-of-fit diagnostics, and `ln(s)` variation models. Step 4 optimises **multiple target distances (one row per target)** for most or least repeatable settings. Step 5 runs **isolated multi-target confirmation batches** (mean ± 95% CI, observed SD/CV, hit/miss status) without altering Step 2's DOE data — all 100% offline.
- **Export Capabilities:** Download raw shot data (including `A_coded`–`E_coded` alongside actual settings) or confirmation summaries as `.csv`, or copy tab-separated rows ready for Minitab, JMP, or Excel.
- **Interactive In-App Guide:** Built-in collapsible guide (collapsed by default) detailing factors, bounds, and the 5-step DOE workflow.
- **Color Themes (Zero Storage):** Switch live between **Dark**, **Light**, and **Schneider** (`#009E4D` Spanish Green) themes — including the studio canvas and Pareto chart legend — kept in memory only (no cookies or `localStorage`).

---

## 💻 Getting Started & Local Development

### Prerequisites
- Node.js (v20.19+ or v22.12+, required by Vite 8)
- npm or pnpm

### Installation
```bash
# Clone or navigate to the repository
cd digital-catapult

# Install dependencies
npm install
```

### Running Locally
```bash
# Start Vite development server
npm run dev
```
Open your browser at the displayed local URL (typically `http://localhost:5173`).

### Production Build
```bash
npm run build       # multi-file build in dist/, for a web server
npm run preview     # serve the built dist/
```

### Sharing it with people who don't have npm

```bash
npm run build:standalone     # -> standalone/digital-catapult.html
```

This produces the **entire application as one self-contained ~260 kB HTML file** —
no server, no install, no internet connection, no external references of any
kind. Double-click it, host it, email it, or drop it on a network share. A
current copy is committed to the repository, so most people can just download
that file and open it.

See **[DEPLOYMENT.md](DEPLOYMENT.md)** for hosting options, SharePoint and
Confluence specifics, browser requirements, and the notes an IT security review
will ask for.

### Design of Experiments course

The repository ships a complete DOE teaching package built on the simulator:

- **[course/student-workbook.md](course/student-workbook.md)** — seven labs (Labs 0–6) taking students from baseline noise and 5-factor screening through response-surface optimisation, robust settings, confirmation, and statistical power.
- **[course/instructor-guide.md](course/instructor-guide.md)** — full answer key, ground truth on the noise model, timings, common errors and a marking rubric.
- **[course/instructor-guide-n1.md](course/instructor-guide-n1.md)** & **[course/data-n1/](course/data-n1/)** — companion unreplicated (`n = 1`) revision demonstrating saturated designs, Lenth's PSE, and the cost of dropping replication.
- **[course/lecture-slides.html](course/lecture-slides.html)** & **[course/lecture-slides-n1.html](course/lecture-slides-n1.html)** — slide decks for the replicated and unreplicated courses, plus a Quarto + Observable JS template in **[course/quarto/doe-results-demo.qmd](course/quarto/doe-results-demo.qmd)**.
- **Lab 6 on power** — students raise the noise until a real factor stops being detectable, then buy it back with replication. `npm run power` produces the supporting tables.
- **[course/data/](course/data/)** — pre-generated data sets for every design.

```bash
node doe/run-study.mjs             # run the whole study and print the answer key
node doe/run-study.mjs --target=14 # optimise to a different target distance
node doe/run-study.mjs --noise=3   # the same study on a badly behaved machine
node doe/run-study.mjs --reps=1    # run the unreplicated (n = 1) revision
node doe/run-study.mjs --write     # also regenerate course/data/
npm run power                      # how often does each design detect each factor?
```

The study runs three designs in sequence — a 2^(5-2) resolution III screen, a 2^(5-1) resolution V de-aliasing design with centre points, and a Box-Behnken response surface — then fits a quadratic model, solves it for a target distance, and confirms the answer against the simulator. Designs can also be loaded straight into the app from *(B) Standard DOE Generator*, and the *Seed* field makes any data set reproducible.

### Tests
The physics solver, DOE engine, pure `io/tabular.js` validator/parser, browser analysis orchestrator, CSV reproducibility, and standalone offline security claims are covered by `node:test` — no test framework to install.
```bash
npm test                                   # whole suite (97 tests)
node --test test/physics.test.mjs          # one file
node --test --test-name-pattern="pivot"    # one test
```

---

## 🗂️ Project Layout

| File | Responsibility |
|---|---|
| `index.html` | Single-page markup for the standalone top-level Catapult Studio, 5-step workflow, collapsible User Guide, and tables. |
| `style.css` | Theme tokens (`Dark`, `Light`, `Schneider #009E4D`) and responsive layout styling. |
| `constants.js` | Single source of truth for geometry, masses, factor bounds and the shared coordinate convention. |
| `physics.js` | Pure solver (no DOM): `machineState`, `solveLaunch`, `calculateLaunch`, `simulateShot`, `predictSigma`, `trajectoryAt`, `apexHeight`, `makeRng`, `randomNormal`. |
| `studio.js` | `CatapultStudio` — single unified top-level 2.5D interactive & animated catapult studio serving both factor exploration (`A–E` handles, live `Ŷ ± 2σ` bell curve, 5-stage launch animation with `0.5× Slow-Mo`, strobe trail, release velocity vector & 10× tape loupe, `−1 vs +1` comparison shots, 5-shot `Y` burst, Demo Tour) and Step 2 DOE batch execution (auto-scaled multi-run arcs, `Target` marker line, stacked `#id` flags, Batch Telemetry HUD, watchdog & cancellation). |
| `main.js` | 5-step auto-collapsing workflow controller, unified `CatapultStudio` wiring, factor *Include* checkboxes & *Hold* values, editable DOE vs. physical levels (incl. `CCD-Ready`), separated *(A) Custom DOE* (`Runs 1–256`, CSV, `a.1`/`a.2` Paste/Map, strict validation & opt-in *Clamp*) vs. *(B) Standard DOE Generator* (no *Load* button, dynamic `k = 2..5`, inline *Centre pts* & *CCD α*), `0–1` Random Effects slider + presets, per-step Clear & Clean Slate, run batching, multi-target Optimise & Confirm tables, CSV/TSV export (including `A_coded–E_coded`). |
| `io/tabular.js` | Pure zero-DOE CSV/TSV parser & validator (imports only `constants.js`): `CODING_WINDOWS` (incl. `ccdReady`), `factorStats`, `convertStep1Value`, `autoMapHeaderless`, `inspectTabularText`, `buildConfigsFromTable`, `parseConfigCsv`, `validateDesignRows`. |
| `doe/` | Design generators (incl. `centralComposite`, `augmentWithCcd`, `rotatableAlpha`, `maxFeasibleAlpha`, `checkAlphaFeasibility`), OLS/ANOVA/optimisation, browser-safe analysis orchestrator (`browser-analysis.js`, re-exporting `io/tabular.js`), and the CLI study/power runners. |
| `test/` | `node:test` suites for physics, DOE analysis, `io/tabular.js` & CCD validation, CSV reproducibility, studio, and standalone security claims. |
| `vite.config.js` | Dual Vite build configuration (standard HTTP build in `dist/` and classic IIFE build for `--mode standalone`). |
| `scripts/build-standalone.mjs` | Inlines the standalone Vite output into one self-contained `file://`-safe HTML file. |
| `standalone/digital-catapult.html` | Committed ~260 kB offline single-file distribution. |
| `.github/workflows/ci.yml` | GitHub Actions CI verifying `npm ci`, `npm test`, `npm run build`, `npm run build:standalone`, and standalone bundle freshness. |
| `course/` | Student workbook, instructor answer keys (replicated & `n = 1`), slide decks, Quarto template, and pre-generated CSV data sets. |

Because `physics.js` and `studio.js` both import their geometry from `constants.js`, the drawn machine cannot drift out of step with the solved physics.

---

## 📖 Recommended DOE Exercises

1. **Screening Experiment ($2^5$ or $2^{5-1}$ Fractional Factorial):**
   - Test low ($-1$) and high ($+1$) settings for each of the 5 factors.
   - Determine which factors are statistically significant for distance vs. variation.
2. **Target Matching:**
   - Find factor settings that consistently achieve exactly $10.0\text{ m}$ while minimising variation. Use 5+ replicates so the observed standard deviation is a meaningful response.
3. **Response Surface Design (Box-Behnken / Central Composite):**
   - Explore non-linear curvature in **Stop Angle and Pull-Back Angle** to hit a $10.0\text{ m}$ target with minimal variation (or locate peak range).
