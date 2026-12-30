# Digital Catapult — DOE Instructor Guide

Answer key, teaching notes and ground truth for the seven-lab (Labs 0–6) Design of
Experiments course built on the Digital Catapult simulator.

**Companion documents:** `course/student-workbook.md`, `course/instructor-guide-n1.md` (unreplicated `n = 1` revision with `course/data-n1/`), `course/lecture-slides.html`, and `course/lecture-slides-n1.html`.

---

## 1. Course at a glance

| Lab | Topic | Design | Shots | Time |
|---|---|---|---|---|
| 0 | Measurement and baseline noise | Repeated runs | 40 | 30 min |
| 1 | Screening, aliasing, resolution | 2<sup>5−2</sup> res III, 3 reps | 24 | 60 min |
| 2 | De-aliasing, interactions, curvature | 2<sup>5−1</sup> res V + 4 CP, 3 reps | 60 | 75 min |
| 3 | Response surface, target setting | Box-Behnken (3 factors), 15 reps | 225 | 90 min |
| 4 | Robust settings, variation response | (same data) | 0 | 60 min |
| 5 | Confirmation and reporting | 2 settings × 30 | 60 | 30 min |
| 6 | Noise, power and replication | Re-runs at varied noise | ~1,740 | 60 min |
| | | | **~2,150** | **~6.75 h** |

Runs comfortably as a one-day workshop or four 90-minute sessions. Labs 3 and 4
share one data set — collect it once. Lab 6 is self-contained and can be taught
on its own, or dropped if time is short — though it is the lab students remember.

**Prerequisites.** Descriptive statistics, the normal distribution, and reading
an ANOVA table. Regression is helpful but is re-taught in context. No calculus.

**What the course is really teaching.** Not "how to run a factorial" — software
does that. The arc is: *cheap experiments buy you rankings and nothing more;
resolution has a price; a target does not determine a unique answer; and the
leftover freedom is where robustness lives.*

---

## 2. Setup and reproducibility

Every lab specifies a **seed**. With the same design, the same replicate count
and the same seed, the simulator produces the same data — in the browser app and
in the offline toolkit alike. This has been verified shot-for-shot.

Students can therefore either generate their own data or use
`course/data/*.csv`; both routes give the numbers in this key.

**Distributing the simulator.** Students do not need Node. Hand out
`standalone/digital-catapult.html` — one ~260 kB file that runs from a
double-click, a network share or any static host, offline, with no install
rights. See [DEPLOYMENT.md](../DEPLOYMENT.md) for SharePoint and Confluence
specifics and for the answers a security review will want. Build a fresh copy
with `npm run build:standalone`.

**Using the 5-step browser workflow.** Above the workflow bar sits a single
collapsible **Interactive Catapult Studio** (draggable handles `A–E`,
`0.5× Slow-Mo`, 5-stage launch animation with strobe trail & `v₀ @ θ` vector,
`−1 vs +1` comparison shots, *Demo Tour*, 10× tape loupe, and 5-shot `Y`
burst) that also animates Step 2 DOE batch runs (with *× Exit Batch View*).
Below it, the simulator organizes labs top-down as `1. Design → 2. Execute →
3. Analyse → 4. Optimise → 5. Confirm` (with *Expand / Collapse*, *Expand All*,
per-step *Clear*, *↺ Clean Slate*, and in-memory **Dark / Light / Schneider
`#009E4D`** themes). Step 1 starts with an editable **Factors & DOE Levels**
table featuring *Include* checkboxes (unchecked factors hold a constant physical
value) and a **`CCD-Ready (Headroom)`** window preset, plus an **Actual / Coded
(−1 / +1)** toggle. Below it, **Design source** separates **(A) Custom DOE**
(`Runs 1–256` on `change`/`Enter` with inline shrink confirm, CSV, and
Paste/Map with `a.1` header verification and `a.2` strict validation / opt-in
*Clamp*) from **(B) Standard DOE Generator** (dynamic `k = 2..5` designs with no
*Load* button, inline *Centre pts*, and *CCD α* feasibility feedback). Step 2
provides the continuous `0–1` **Random Effects** slider (plus `2x–5x` presets
for Lab 6), *Instant* mode, and CSV exports including `A_coded–E_coded`. Steps
3–5 run analysis, multi-target optimisation, and isolated confirmation
completely offline — Step 3 preserves per-run Box-Behnken centre SDs when
fitting `ln(s)`, matching `doe/run-study.mjs` and external tools (`R² = 0.8318`
on 15 runs, 8 residual df, `ln(s)` effect `C = 0.723`, `B` significant at
`p = 0.031`, optimal robust setting `C = -1.000`).

**Regenerating everything:**

```bash
npm install
node doe/run-study.mjs --write       # prints the full study, rewrites course/data/
node doe/run-study.mjs --target=14   # any other target distance
node doe/run-study.mjs --noise=3     # the same study on a badly behaved machine
npm run power                        # power tables for Lab 6
npm test                             # 97 tests across physics, DOE, io/tabular, CSV/mapper, studio, and build checks
```

**A caution worth passing on.** If a student edits the configuration table by
hand rather than using *(B) Standard DOE Generator*, the run order changes and
so do the random draws. Their conclusions will match; their third decimal will
not. This is a good thing to let happen once, then discuss.

---

## 3. Ground truth (instructors only)

Students never see this. The simulator perturbs the *physical state* of the
machine on every shot and re-solves the mechanics, so the scatter in distance is
an emergent consequence of the settings rather than an assumed formula.

Noise sources, from `constants.js`:

| Source | Magnitude (1σ) |
|---|---|
| Band stiffness | 2.0% relative |
| Stop-angle rebound | 0.28° **× (1 + 0.055 × release velocity)** |
| Cup radius play | 0.004 m |
| Operator pull-back error | 0.60° |
| Ball mass | 1.5% relative |
| Tape measurement | 0.040 m |

**The mechanism that makes Lab 4 work** is the bolded term: the arm rebounds off
the stop less repeatably the harder it arrives. Two settings can travel the same
distance — one lofted and slow, one flat and fast — and the fast one scatters
noticeably more. Nothing in the students' data reveals this directly; they must
infer it from the fitted variation model. Hold it back until the Lab 4 debrief.

**The noise scale.** The *Random Effects* (Noise) control multiplies every magnitude in that
table by the chosen factor before each shot. It does **not** scale
`stopAngleVelocityCoupling`, which sets the *shape* of the variance structure
rather than its size — so the lofted-versus-flat robustness lesson holds at
every noise level. Verified: σ scales exactly linearly, and the delta method
tracks Monte Carlo to within 0.3% at `1x` noise (within ~0.6% up to `5x`; pinned
within 5% in `test/physics.test.mjs`).

The physics itself never changes. A factor that is real at `1x` is equally real
at `5x`; only the scatter around it grows. Every conclusion in Labs 0–5 assumes
`1x`, and the answer key below is invalid at any other setting.

`physics.js` exposes `predictSigma(factors, noiseScale)`, a delta-method estimate
of the true σ at any settings, agreeing with Monte Carlo to within 0.3% at `1x`
noise. Use it to check student answers instantly.

---

## 4. Answer key

Values below come from the specified seeds. Accept anything within sampling
error; students using their own random data should match the *pattern*, and
effect estimates within roughly ±10%.

### Lab 0 — Baseline noise

| | Setting 1 (160, 105, 3, 3, 2.25) | Setting 2 (190, 105, 4.5, 3, 2.25) |
|---|---|---|
| Mean (m) | 8.558 | 15.059 |
| *s* (m) | 0.2195 | 0.3646 |
| CV | 2.57% | 2.42% |
| SE of mean (n=20) | 0.049 | 0.082 |
| True σ | 0.1933 | 0.3774 |

**Q0.1** With *s* ≈ 0.22 and *n* = 20, SE ≈ 0.05 m, so a difference below about
0.14 m (≈ 2·√2·SE) is not distinguishable. Students who say "any difference I
can see on the ruler" have missed the point.

**Q0.2** σ is clearly *not* constant — it nearly doubles. So variation is a
response in its own right, and any analysis assuming constant variance is on
thin ice. This foreshadows Lab 4 and justifies the log transform there.

**Q0.3** The intended realisation: 60 shots at one setting estimate that mean to
±0.06 m but tell you nothing about *any other* setting. Spread over 20 settings
they estimate each mean only to ±0.13 m but map the whole space. Experiments buy
**contrast**, not precision. This is the single most important idea in the
course; spend time here.

> **Teaching note — physical limits ≠ DOE levels.** Before launching Lab 1,
> use the top-level *Catapult Studio* and demonstrate two extremes: (1) set
> `A = 90°, B = 120°` to show the `0 m` dud corner caused by blindly running at
> physical stops; (2) shrink `A` to `159–161°` (`ΔY ≈ 0.26 m`, ~`1.4σ`) and fire
> `−1 vs +1` comparison shots to show how an overly timid window hides a real
> effect inside `σ ≈ 0.19 m` noise. Emphasize that Screening (`130–190°`) and
> RSM (`150–190°`) are deliberate engineering choices driven by objective,
> curvature, feasibility, and sequential headroom.

### Lab 1 — Screening (seed 1001)

**Q1.1** I = ABD = ACE = BCDE. (Common error: stopping at two words. ABD × ACE =
BCDE — every product of generators is also a defining word.)

**Q1.2 / Q1.3** Resolution **III**: shortest word has three letters, so main
effects are aliased with two-factor interactions.

| Effect | Aliased with |
|---|---|
| A | BD, CE |
| B | AD |
| C | AE |
| D | AB |
| E | AC |

**Effects table** (main effects on 24 shots):

| Effect | Estimate | *p* | % contribution | Rank |
|---|---|---|---|---|
| A | 8.064 | 1.8 × 10⁻¹⁶ | 54.8 | 1 |
| D | 5.187 | 4.0 × 10⁻¹³ | 22.7 | 2 |
| B | 4.007 | 3.1 × 10⁻¹¹ | 13.5 | 3 |
| C | 2.503 | 5.3 × 10⁻⁸ | 5.3 | 4 |
| E | 1.709 | 9.8 × 10⁻⁶ | 2.5 | 5 |

R² = 0.9880.

**Q1.4** A dominates; E is the clear drop candidate at 2.5%.

**Q1.5** The apparent D effect is inseparable from AB. In Lab 2 it turns out
that AB is genuinely large (9.1%), so part of what looked like "D" here was the
AB interaction. Students who spot this before seeing Lab 2 deserve credit.

**Q1.6** Replication estimates *pure error* — repeat shots at identical settings
differ only by noise. The 8-run, 5-factor main-effects fit has 2 residual df
(and zero df for interactions), while replication supplies pure-error df for
the *F* tests without relying on interaction terms being zero.

### Lab 2 — De-aliasing (seed 2002)

**Q2.1** I = ABCDE, resolution **V**. Main effects aliased with four-factor
interactions; two-factor interactions aliased with three-factor interactions.
Both are negligible in practice, so everything of interest is clean.

**Q2.2** Sixteen runs instead of eight buys the ability to *separate* main
effects from two-factor interactions — the thing Lab 1 could not do.

**Effects** (16 factorial runs × 3 shots):

| Term | Effect | % contribution |
|---|---|---|
| A | 7.566 | 65.28 |
| **AB** | **2.821** | **9.07** |
| B | 2.731 | 8.51 |
| D | 2.307 | 6.07 |
| C | 2.219 | 5.62 |
| AC | 1.189 | 1.61 |
| AD | 1.106 | 1.39 |
| BC, BD, CE, DE, AE | 0.51–0.64 | 0.29–0.47 |
| E | 0.439 | 0.22 |
| CD | 0.326 | 0.12 |
| BE | −0.026 | 0.00 (*p* = 0.67) |

R² = 0.9987.

**Q2.3** AB — an *interaction* is the second-largest term in the model. Students
who ran only main effects would have missed it entirely.

**Q2.4** D fell from 5.187 to 2.307. In Lab 1, D was aliased with AB (`D = AB`),
so its estimate was inflated by the **full** AB effect (`E[D̂] = D + AB`).
Checking: `2.307 + 2.821 = 5.128 m` — matching Lab 1's `5.187 m` to within
`0.06 m`, with the tiny residual due to random noise across different runs.
Full marks for identifying the alias as the cause.

**Q2.5** With 48 shots even a 0.12% term reaches significance. Practical
significance is the filter: keep A, B, C, D and AB (and arguably AC, AD), drop
everything under about 1%. The teaching line: *statistical significance answers
"is it real?"; percent contribution answers "do I care?"*

**Q2.6** At B low the A effect is smaller; at B high it is larger — the lines
diverge. Mechanically, a higher stop angle both lofts the shot and gives the
extra energy from a bigger pull-back more distance to work with. Look for
students who describe the interaction *physically* rather than just naming it.

**Q2.7 curvature**

| | Value |
|---|---|
| Mean of 16 factorial runs | 7.445 m |
| Mean of 4 centre runs | 8.169 m |
| Difference | −0.724 m |
| *F* (1, 11) | 133.83 |
| *p* | 1.7 × 10⁻⁷ |

The 11 denominator degrees of freedom are pure error from the centre points:
4 centre runs × 3 shots = 12 centre shots, so 12 − 1 = 11. Students who write
4 − 1 = 3 get a *p* of 1.4 × 10⁻³ — the same conclusion, but it is worth
correcting, because the same slip hides real lack of fit in less clear-cut
cases.

Highly significant. The centre sits *above* the corner average, so the surface
is domed — a two-level model would systematically under-predict the middle.

**Q2.8** A plane fitted to the corners misses the centre by three-quarters of a
metre. Aiming at 10 m with it would land you consistently off target. R² is
computed only at the points you visited and says nothing about the middle.

**Q2.9** Carry A, B, C; drop E (0.22%); fix D at its centre. Accept dropping C
instead of D if argued from the numbers — their contributions differ by under
half a percentage point.
Reward students who note that D and C are nearly tied and that fixing one is a
judgement call, not a result.

### Lab 3 — Response surface (seed 3003, 15 replicates)

**Q3.1** A mean over *n* shots has standard error σ/√n; a standard deviation is
far noisier and needs far more data. The mean model would be fine on 3 reps —
the variation model in Lab 4 is the reason for 15. See §5 for the evidence.

**Q3.2** Box-Behnken never sets **all three** factors to their extremes
simultaneously (avoiding the `(±1, ±1, ±1)` cube corners) and uses only three
levels. A central composite design's axial points would sit
outside the declared window — at pull-back angles the machine may not reach.

**Fitted mean model** (coded units):

```
Distance = 9.6332 + 2.4544·A + 2.0665·B + 2.0531·C
                  + 1.0496·AB + 0.5789·AC + 0.6759·BC
                  − 0.2371·A² − 0.5072·B² − 0.0684·C²
```

| | Value |
|---|---|
| R² | 0.9937 |
| Adjusted R² | 0.9935 |
| Residual df | 215 |
| MSE | 0.0549 |

Contributions: A 38.4%, B 27.2%, C 26.9%, AB 3.5%, BC 1.5%, AC 1.1%,
B² 0.76%, A² 0.17%, C² 0.01% (*p* = 0.031).

**Q3.3** B² is the largest quadratic term (−0.507). It is the stop angle that
bends the surface — launch angle has an optimum, while pull-back and band
tension are close to monotonic over this window. This matches the Lab 2
curvature finding.

**Q3.4 lack of fit:** *F* = 4.87 on (3, 212), *p* = 0.0027 — **significant**.
This is deliberate and is the best discussion in the course. With 225 shots pure
error is pinned down so tightly that a practically irrelevant inadequacy becomes
detectable. Residual SD is √0.0549 = 0.234 m, and confirmation runs land within
0.12 m of prediction. The model is statistically inadequate and practically
excellent. Students should conclude: *report it, understand it, then use the
model anyway* — and know why.

**Q3.5** Predicted at centre 9.633 m; observed centre means 9.628, 9.694, 9.578.
Excellent agreement.

**Q3.6** Infinitely many solutions — a two-dimensional surface within the cube.
Three representatives, all predicting 10.00 m:

| C fixed | A | B | Pull-back | Stop | Bungee | True σ |
|---|---|---|---|---|---|---|
| −0.8 | 0.360 | 0.967 | 177.2° | 111.7° | 1.80 | 0.2075 |
| 0.0 | −0.237 | 0.646 | 165.3° | 109.0° | 3.00 | 0.2193 |
| +0.8 | −0.028 | −0.412 | 169.4° | 100.0° | 4.20 | 0.2662 |

**Q3.7** On the second response. The target constrains the mean and leaves a
whole ridge free; spend that freedom on minimising variation.

### Lab 4 — Robust settings

**Fitted ln(s) model:**

```
ln(s) = −1.6214 + 0.2504·A + 0.2093·B + 0.3611·C
                − 0.0038·AB + 0.1355·AC − 0.1260·BC
```

| Term | % contribution | *p* |
|---|---|---|
| C | 42.7 | 0.0020 |
| A | 20.5 | 0.0141 |
| B | 14.3 | 0.0310 |
| AC | 3.0 | 0.266 |
| BC | 2.6 | 0.299 |
| AB | 0.0 | 0.974 |

R² = 0.8318, adjusted R² = 0.7057. Observed *s* ranged 0.094 to 0.347 m.

**Q4.1** C (bungee) drives variation hardest at 42.7%, but A drives the *mean*
hardest at 38.4%. The two responses have different leaders — which is precisely
what makes robust optimisation possible.

**Q4.2** Adjusted R² of 0.71 against 0.99. The mean model was fitted to 225
individual shots; the variation model to 15 standard deviations, each estimated
from only 15 shots. A standard deviation is an intrinsically noisy statistic.

**Optimisation results:**

| | A | B | C | Pull-back | Stop | Bungee | Predicted *s* | True σ |
|---|---|---|---|---|---|---|---|---|
| Most repeatable | 0.989 | 0.388 | −1.000 | 189.8° | 106.8° | 1.50 | 0.176 | 0.211 |
| Least repeatable | 0.987 | −0.811 | 0.501 | 189.7° | 96.6° | 3.75 | 0.289 | 0.320 |

**Q4.3** The robust setting draws the arm far back against a *soft* band and
releases late, lofting the ball. The fragile one uses a stiffer band and
releases early, firing flat and fast. Both land at 10 m.

**Q4.4** The good answer: the flat shot needs more speed to cover the same
ground, the arm arrives at the stop harder, and a harder impact means a less
repeatable release angle. Students cannot derive this from the data alone —
accept any answer that reasons from "faster arrival ⇒ less consistent release".
This is the moment to reveal the velocity-coupled noise term from §3.

Note the robust optimum sits at **C = −1**, the edge of the region. Honest
reading: the data says "go softer than we tested". A good next experiment
extends the window downward. Reward students who say so rather than reporting
the boundary as if it were an interior optimum.

### Lab 5 — Confirmation (seeds 9001 / 9002, 30 shots)

| | Predicted | Observed mean | Observed *s* | 95% CI on mean |
|---|---|---|---|---|
| Most repeatable | 10.00 | 9.894 | 0.198 | ±0.071 |
| Least repeatable | 10.00 | 9.859 | 0.372 | ±0.133 |

**Q5.1** Both fall about 0.11–0.14 m short — just outside the confidence
interval for the robust setting. The model is very slightly optimistic near the
region boundary, where A ≈ +1 and C = −1. For a 10 m target a 1% bias is
usually acceptable; say so, and say why you know it.

**Q5.2** 46.7% reduction in observed *s* (true reduction 34.0%; the difference
is sampling error in *s* at *n* = 30 — worth pointing out).

**Q5.3** Because *s* is a much noisier statistic than the mean. With *n* = 30
the sampling error of *s* is roughly 13%, so a predicted-versus-observed gap of
that size is expected, not evidence of a bad model.

**Q5.4** All three are defensible; grade the reasoning:
- (a) more runs in the same region — lowest value, the ridge is already mapped;
- (b) widen the ranges — well supported, since the optimum is pinned at C = −1;
- (c) attack the machine noise — the highest-leverage answer, and the honest one:
  DOE found the best settings *for this machine*, and further gains require
  changing the machine, not the settings.

### Lab 6 — Noise and power

This lab exists because power is the concept students most reliably fail to
absorb from a lecture. Here they run into it.

**6.1 — one seed, four noise levels** (resolution V, 16 × 2, seed 6001, main
effects + two-factor interactions):

| Noise | Typical *s* | E effect | *p* for E | C effect | *p* for C |
|---|---|---|---|---|---|
| 0.5x | 0.064 | 0.470 | 2.8 × 10⁻¹¹ | 2.039 | 2.8 × 10⁻²¹ |
| 1x | 0.127 | 0.489 | 3.2 × 10⁻⁷ | 1.960 | 3.1 × 10⁻¹⁶ |
| 3x | 0.385 | 0.568 | 5.1 × 10⁻³ | 1.640 | 6.6 × 10⁻⁸ |
| 5x | 0.648 | 0.651 | 4.0 × 10⁻² | 1.315 | 3.5 × 10⁻⁴ |

**Q6.1** The *estimate* wanders between 0.47 and 0.65 — it is unbiased, just
imprecise. The *p*-value moves by nine orders of magnitude. Effect size is a
property of the process; the *p*-value is a property of the process **and** the
experiment. Students who say "the effect got bigger" have misread the table:
the estimate drifting upward here is noise, not signal.

**Q6.2** A *p*-value is a statement about the **evidence**, not about the
effect. It answers "could sampling noise alone have produced a result this
large?", and that depends entirely on how much noise there is and how many
observations you bought.

**Q6.3** C's true effect is about 2.1 m against E's 0.37 m — nearly six times
larger. Signal-to-noise scales with effect size, so C survives noise that
buries E. This is the intuition behind every power calculation.

> **Note this seed detects E at every level, including 5x.** That is
> deliberate. Students who conclude "so a 32-shot design is fine at 5x noise"
> have made exactly the error 6.2 is designed to catch, and the transition
> lands much harder for having let them make it.

**6.2 — power by repetition** (3x noise, seeds 6101–6108):

| Strategy | Shots | Detected | Empirical power |
|---|---|---|---|
| 16 runs × 2 replicates | 32 | 4 / 8 | ~50% |
| 16 runs × 6 replicates | 96 | 8 / 8 | ~100% |
| 32 runs (full 2⁵) × 2 | 64 | 3 / 8 | ~38% |

At 5x noise the same three come out 3/8, 5/8 and 1/8.

**Q6.4** Almost none. A single experiment at 3x noise is a coin toss for E; the
answer they wrote down in 6.1 was one draw from that distribution. Reward
students who connect this to the reproducibility of published findings.

**Q6.5** Replication fixed it. The full factorial used twice the shots of the
32-shot design and did *not*.

**Q6.6** The key question in the lab. In the full factorial, every three-, four-
and five-factor interaction is unmodelled and lands in the residual; at 3x noise
the residual SD runs about 1.77× the measured within-run SD, against about 1.28×
for the half-fraction, which absorbs those higher-order terms into its
two-factor estimates instead. The larger *n* is spent paying for the inflated
error term rather than buying precision.

**Q6.7** *Runs buy resolution; replicates buy power.* Runs let you separate
effects from each other. Replicates let you separate effects from noise. Only
the second is what fails when the machine gets noisy, so only the second fixes
it. Accept any wording that keeps those two jobs distinct.

**6.3 — zero noise.** Every within-run standard deviation is zero (to floating
point: about 10⁻¹⁵). Pure error is therefore zero, every *F* ratio is infinite
and every *p*-value is 0.

**Q6.8 / Q6.9** With no pure error the *F* test has no yardstick, so every
departure however trivial is "infinitely significant". The curvature test
returns *p* = 0 and means nothing. Significance testing is a comparison of
signal against noise; with no noise there is nothing to compare against.

**Q6.10** One replicate, and DOE would collapse to solving simultaneous
equations — a purely deterministic exercise. Every statistical tool in this
course exists because of variation. Worth stating explicitly: **statistics is
not the point of DOE; variation is. Statistics is just how you cope with it.**

**6.4 — the trap** (resolution III, 8 × 2, 3x noise, seed 6004): the E effect
comes out **1.586 m** with *p* = 4.1 × 10⁻³ — comfortably significant, on half
the shots of the design that struggled.

**Q6.11 / Q6.12** E's true effect is 0.37 m. In this design E is aliased with
AC, which is genuinely large, so the column estimates E + AC and is inflated
more than fourfold. The design looks powerful because it is measuring the wrong
quantity with confidence. **More power for a biased estimate is worse than less
power for an unbiased one**, because it removes the one signal — a wide
confidence interval — that might have made you cautious.

**Q6.13** Something like: *cutting the experiment in half does not halve what
you learn — it decides which questions you are no longer allowed to ask, and
the design will not warn you.* Grade on whether they distinguish precision from
bias.

### Running the power study yourself

```bash
npm run power                          # 200 trials default; pass --trials=500 to match the table below
node doe/power-study.mjs --trials=50   # quick version for a live demo
```

It repeats each experiment many times over and reports how often each factor is
found. Projecting this table while students are arguing about a single
*p*-value is the fastest way to end the argument. The full output at 500 trials:

```
2^(5-1) res V   16 runs x 2 shots = 32 shots per experiment
  noise |    A    B    C    D    E
   0.5x |  100  100  100  100  100
     1x |  100  100  100  100  100
     2x |  100  100  100  100   77
     3x |  100  100  100  100   48
     5x |  100  100  100  100   22

2^(5-1) res V   16 runs x 6 shots = 96 shots per experiment
   0.5x |  100  100  100  100  100
     1x |  100  100  100  100  100
     2x |  100  100  100  100  100
     3x |  100  100  100  100   90
     5x |  100  100  100  100   50
```

A, B, C and D are never in doubt. E is the entire lesson.

### Teaching the noise control elsewhere

- **Before Lab 1.** Run one configuration at `0x` and at `3x`, ten shots each.
  Thirty seconds, and it establishes what "process variation" means physically
  before any statistics are attempted.
- **During Lab 2.** Ask half the room to run the curvature test at `1x` and half
  at `5x`. They will reach different conclusions from the same true curvature.
- **As an exam question.** Give a *p*-value and ask what else you would need to
  know before acting on it. The answer is the noise level and the design.

---

## 5. The replication economics table

Worth showing at the Lab 4 debrief. The Box-Behnken design was re-run at
different replicate counts; each time the variation model was fitted and used to
choose robust settings, then scored against the true best achievable σ (0.2054 m
at a 10 m target):

| Replicates | Shots | ln(*s*) adj R² | True σ achieved | Above best |
|---|---|---|---|---|
| 6 | 90 | 0.598 | 0.2305 | 12.2% |
| 10 | 150 | 0.490 | 0.2105 | 2.5% |
| 15 | 225 | 0.706 | 0.2109 | 2.7% |
| 20 | 300 | 0.644 | 0.2106 | 2.5% |
| 30 | 450 | 0.888 | 0.2118 | 3.1% |

The mean model is excellent at every one of these. The variation model needs
roughly ten replicates before its *recommendation* becomes trustworthy — and
note that adjusted R² is not monotone in replication, because each fit sees a
different noisy realisation. **The decision stabilises before the statistic
looks impressive.** That distinction is worth drawing out.

---

## 6. Common student errors

1. **Reading the effect straight off the coefficient.** In coded units the
   effect is *twice* the coefficient.
2. **Analysing run means instead of individual shots.** A saturated 16-run
   design has zero residual degrees of freedom on means. Fitting the 48 shots
   is what supplies pure error.
3. **Including centre points in the interaction fit.** They carry no interaction
   information; reserve them for the curvature test.
4. **Trusting a resolution III design.** The most common conceptual failure.
   Insist on the alias table *before* the analysis.
5. **Declaring victory on R².** R² of 0.99 in Lab 2 coexists with badly
   significant curvature. R² measures fit at the points you visited.
6. **Reporting a boundary optimum as an interior one.** See Lab 4.
7. **Chasing *p*-values in Lab 2.** With 48 shots nearly everything is
   significant. Redirect to percent contribution.
8. **Skipping the confirmation run.** A model is a hypothesis until tested at a
   setting it has never seen.
9. **Mixing up the two factor windows.** Labs 1–2 and Labs 3–5 use different
   low/high values for A, B and C. Appendix A of the workbook has both.
10. **Leaving the noise control off 1x during Labs 0–5.** Every number in the
    answer key assumes the default. If a student's results are uniformly wider
    or narrower than expected, check this first — it is the single most likely
    cause of a mismatch.
11. **Treating noise as a sixth factor.** It is a property of the machine, not
    something you set to optimise the process. Students who put it in the design
    matrix have misunderstood what a factor is.
12. **Concluding a factor is absent because *p* > 0.05.** Failing to detect is
    not the same as demonstrating absence. Lab 6 exists to make this concrete;
    look for it resurfacing in the final report.
13. **Equating physical equipment limits with DOE −1 / +1 levels.** Stretching
    all factors to hardware stops produces infeasible dud corners (e.g.,
    `A = 90°, B = 120°`), strong curvature, and excess wear/scatter; choosing
    an overly narrow range buries real effects under noise and kills power.
    Remind teams that the DOE window is an engineering decision matched to the
    objective and revised between screening and RSM.

---

## 7. Assessment rubric

| Criterion | Weight |
|---|---|
| Alias structure derived correctly and its consequences stated | 15% |
| Screening conclusions justified by contribution, not *p*-values alone | 15% |
| Interaction identified and explained physically | 15% |
| Curvature detected, and the right conclusion drawn from it | 10% |
| Quadratic model fitted and diagnosed (including lack of fit) | 15% |
| Target settings derived, with the non-uniqueness recognised | 10% |
| Variation modelled and used to choose among on-target settings | 10% |
| Confirmation run performed and honestly reported | 10% |

If Lab 6 is taught, reweight to make room for:

| Criterion | Weight |
|---|---|
| Distinguishes effect size from *p*-value | 5% |
| Recognises that a non-significant factor may still be real | 5% |

Award full marks in the last row for a student whose confirmation *missed* and
who diagnosed why. Deduct from any report whose confirmation matches the
prediction suspiciously exactly.

---

## 8. Variants and extensions

- **Different target.** `node doe/run-study.mjs --target=14` regenerates the
  whole key. Targets from about 5 m to 16 m sit inside the response surface.
- **Full factorial comparison.** `course/data/full-factorial-2^5.csv` holds all
  32 runs × 3 shots. Have half the class analyse the full factorial and half the
  16-run half-fraction, then compare conclusions against cost. They will agree —
  which is the argument for fractionation, made empirically.
- **Blocking.** Set the seed field to different values and treat each as a
  block. Good for teaching blocking and randomisation.
- **A noise budget game.** Tell teams the maintenance department can halve the
  machine noise for the price of 40 extra shots. Should they buy it? The answer
  depends on which factor they are chasing, and working that out is the whole
  skill.
- **Sample-size planning done properly.** Have students use the power study to
  choose a replicate count *before* collecting data, then hold them to it. This
  is the professional version of Lab 6 and the one their employers care about.
- **Sequential budget game.** Give teams 150 shots total and let them choose how
  to spend it across screening, RSM and confirmation. Score on confirmed
  distance-to-target and on σ. This is the best single exercise in the set.
- **Measurement systems analysis.** Lab 0 extends naturally into a gauge R&R
  discussion using the 0.040 m tape error.
- **Split-plot.** Ask which factors would be hard to change on a real catapult
  (band tension) versus easy (pull-back angle) and discuss the design
  implications.

---

## 9. Toolkit reference

| File | Purpose |
|---|---|
| `io/tabular.js` | Pure zero-DOE coding windows (`CODING_WINDOWS`, incl. `ccdReady`), Minitab/Excel/CSV inspection (`inspectTabularText`, `autoMapHeaderless`), strict validator (`validateDesignRows`), and `buildConfigsFromTable` / `parseConfigCsv` |
| `doe/designs.js` | Design generators: full and fractional factorials, alias structure, Box-Behnken, central composite (`centralComposite`, `augmentWithCcd`, `rotatableAlpha`, `maxFeasibleAlpha`, `checkAlphaFeasibility`), centre points, randomisation, coding |
| `doe/analysis.js` | OLS fitting, ANOVA with exact *F* *p*-values, lack of fit, curvature test, target optimiser |
| `doe/catapult-doe.js` | Factor definitions, both windows, design execution, confirmation runs, CSV export |
| `doe/browser-analysis.js` | Browser-safe orchestrator (re-exporting `io/tabular.js`), summary stats, in-app analysis, multi-target optimisation, and isolated confirmation |
| `doe/run-study.mjs` | Runs all three phases and prints this answer key (`--noise=` to change the machine, `--target=` the goal) |
| `doe/power-study.mjs` | Repeats each design many times and reports detection rates (`npm run power`) |

The *F*-distribution routine in `analysis.js` was verified against numerical
integration of the *F* density to about 1 part in 10¹³, and the design
generators reproduce standard run counts (Box-Behnken: 15 / 27 / 46 runs for
3 / 4 / 5 factors).
