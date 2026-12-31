# AveMaria DSP Specification & Porting Guide

[README](../README.md) | [Development](DEVELOPMENT.md) | [Header](../src/avemaria.h) | [Implementation](../src/avemaria.c) | [AI Agent Guide](../AGENTS.md)

This document is the complete technical reference for integrating, tuning, or porting the AveMaria C11 pitch-correction controller (`avemaria_update`) and four-point Cubic Hermite interpolator (`avemaria_hermite`).

---

## 1. Quick Verification

Run the bundled behavioral test suite from the repository root:

```sh
cc -std=c11 -Wall -Wextra -Isrc test/test_avemaria.c src/avemaria.c -lm -o test_avemaria
./test_avemaria
```

Save this example as `smoke.c` in the repository root and run `cc -std=c11 -Isrc smoke.c src/avemaria.c -lm -o smoke && ./smoke`. It reuses one synthetic 450 Hz window to check convergence toward A4 (440 Hz).

```c
#include "avemaria.h"
#include <math.h>
#include <stdio.h>

int main(void) {
    AveMaria voice = {0};
    float history[1920], ratios[30];
    for (int i = 0; i < 1920; ++i)
        history[i] = (float)(0.25 * sin(6.283185307179586 * 450.0 * i / 44100.0));

    for (int step = 0; step < 30; ++step) {
        int n = avemaria_update(&voice, history, 450.0, AVEMARIA_CHROMATIC,
                                0, 100.0, 960, ratios);
        if (n != 30) return 1;
    }
    printf("Final ratio %.5f, predicted pitch %.2f Hz\n",
           ratios[29], 450.0 * ratios[29]);
    return 0;
}
```

Expected output: ratio near `0.978`, predicted pitch near `440 Hz`. Note that `src/avemaria.c` itself does **not** require `-lm`; only the sine generator in the test program does.

---

## 2. Host Contract & Timing Model

Zero-initialize one `AveMaria` struct per mono voice stream and persist it across calls. The host owns the pitch detector, the 1,920-sample rolling audio history, the pitch shifter, and the wet/dry crossfade.

### Function Signature

```c
int avemaria_update(AveMaria *s, const float *history, double hz,
                    unsigned scale, unsigned root, double strength,
                    unsigned frames, float ratios[30]);
```

| Argument | Requirement / Meaning |
|---|---|
| `s` | Non-NULL pointer to persistent per-voice `AveMaria` state (zero-initialize before first use). |
| `history` | 1,920 finite `float` samples in chronological order (`history[1919]` is newest) at **44,100 Hz** (43.54 ms). Expected to be normalized to `[-1, 1]`. Pass `NULL` during warm-up (triggers the rejection/decay path cleanly). |
| `hz` | Estimated fundamental frequency in Hz from the host's pitch detector. Periodicity check accepts `64.0 <= hz <= 1000.0` inclusive; values outside this range (or `NaN`) take the rejection path. |
| `scale` | Allowed semitone bitmask: `AVEMARIA_MAJOR` (`0xab5`), `AVEMARIA_MINOR` (`0x5ad`, natural minor), or `AVEMARIA_CHROMATIC` (`0xfff`). Bit 0 = root, bit 11 = major 7th. |
| `root` | Scale tonic `0..11` (`0 = C, 1 = C#/Db, 2 = D, 3 = D#/Eb, ..., 11 = B`). |
| `strength` | Correction strength `0.0..100.0` percent. `0.0` immediately resets state and returns `0` (dry). |
| `frames` | Output span `1..960` samples. Use `960` for the reference cadence. |
| `ratios` | Caller-owned buffer of at least 30 `float`s. Each entry covers 32 output samples (the final entry covers the remaining `1..32` samples if `frames` is not a multiple of 32). |

### Return Value

| Return | Meaning |
|---:|---|
| `1..30` | Number of valid entries written to `ratios` (`ceil(frames / 32)`). Apply each ratio for 32 samples. A ratio `< 1.0` lowers pitch, `1.0` holds pitch, `> 1.0` raises pitch. |
| `0` | Dry bypass requested (`strength == 0`). Active state has been reset. Ignore stale `note` and `pending` values while their flags are clear. Do **not** read `ratios`. |
| `-1` | Invalid arguments (`s == NULL`, `ratios == NULL`, `frames == 0` or `> 960`, `root >= 12`, invalid `scale`, or `strength` outside `[0, 100]` / `NaN`). State is **unchanged**. Do **not** read `ratios`. |

### Critical Timing Contract

- **One call per 960-sample hop (21.77 ms at 44,100 Hz).** Each call advances internal time by `dt = 960 / 44100` s regardless of `frames`.
- **Do not call per small audio callback.** If your audio engine runs 16-, 32-, or 64-frame callbacks, accumulate 960 samples into the 1,920-sample sliding window (50% overlap), call `avemaria_update` **once**, and consume the 30 returned ratios across subsequent callbacks (e.g., 16-frame callbacks use each ratio twice, calling `avemaria_update` once every 60 callbacks).
- **Unity ratio ≠ dry bypass.** A ratio of `1.0` still routes audio through the active pitch shifter (which can alter phase/timbre). Only a return value of `0` requests dry routing. The host owns the fade. It can hold the final applied ratio until the wet signal reaches silence, then call `avemaria_update` with `strength == 0`. Calling with zero strength resets the controller immediately.

---

## 3. State Machine & Execution Flow

After argument validation the first matching row determines how the controller handles the hop.

| Condition | State change | Output |
|---|---|---|
| Zero strength | Reset active state | Return `0` without writing ratios |
| Rejected observation | Cancel any vote, decay shift and unlock after three rejections | Ramp toward the decayed shift |
| No held note | Lock the nearest allowed note | Compute a new shift and advance age |
| First qualifying vote for a different target | Store the candidate, decay shift and hold age | Ramp toward the decayed shift |
| Second consecutive vote for the same target | Switch notes and reset age before smoothing | Compute a new shift and advance age |
| Otherwise | Keep the current note and cancel any vote | Compute a new shift and advance age |

### Step 1 — Periodicity & Energy Gate (`analyse`)
Removes the DC mean from the 1,920-sample window, computes integer period lag `L = round_to_even(44100 / hz)`, and measures normalized autocorrelation between `a = x[L .. 1919]` and `b = x[0 .. 1919 - L]`:

```text
quality = 2 * dot(a, b) / (dot(a, a) + dot(b, b) + 1e-12)
rms_ok  = (energy > 1920 * 0.003^2)     // RMS > 0.003 (-50.5 dBFS)
pass    = rms_ok && (quality >= 0.55)
```

For normalized finite audio, `quality` is a normalized correlation in the range from -1 to 1. The interval from 0.55 to 0.80 controls the correction weight. Higher values receive full weight.

The implementation computes `dot(a, a) + dot(b, b)` in a single pass as `2 * total_energy - end_energies`, avoiding buffer copies.

- **On failure** (missing window, `hz` out of `[64, 1000]`, low RMS, or `quality < 0.55`):
  - `waiting` is cleared, `shift` decays by `exp(-dt / 0.032) ≈ 0.506` per hop.
  - `bad` increments up to `3`. On the 3rd consecutive failure (`bad == 3`), `valid` and `age` reset to `0`.
  - Note: a rejected hop during active correction still emits decaying ratios (not dry `0`), preventing abrupt clicks on consonants.
- **Limitation:** Because a periodic signal also correlates at `2 * L`, this check alone does not reject octave-down detector errors.

### Step 2 — Pitch Conversion, Scale Search & Hysteresis (`pitch`, `nearest`, `step`)
Pitch is expressed in cents relative to **C4** (`A4 = 440 Hz → 900.0 cents`):

```text
p = 900 + 1200 * log2(hz / 440)
```

`nearest()` searches downward (`lo`) and upward (`hi`) across octave boundaries for the closest semitone whose bit `(semitone - root) mod 12` is set in `scale`. Exact ties favor the lower note.

- **Initial lock:** If `valid == 0`, the first accepted observation locks immediately (`note = candidate`, `valid = 1`).
- **Note replacement:** If `candidate != note`, switching requires a margin of **> 25 cents**:
  ```text
  |p - note| > |p - candidate| + 25
  ```
  For adjacent semitones (100 cents apart), this places the upward switch threshold at **> 62.5 cents** and downward at **< 37.5 cents**, both measured from the lower note.
  - **1st qualifying hop:** Sets `waiting = 1`, `pending = candidate`, decays `shift *= exp(-dt / 0.032)` so the controller stops fighting the slide, and returns without advancing `age`.
  - **2nd consecutive qualifying hop for the same candidate:** Commits `note = candidate`, resets `age = 0`, and falls through to compute the new shift.
  - If the singer returns toward the old note before confirmation, `waiting` clears cleanly.

### Step 3 — Confidence Weighting, Note-Age Envelope & >85% Boost (`step`)

```text
weight = clamp((quality - 0.55) / 0.25, 0, 1)   // 0 at quality=0.55, 1 at quality>=0.80
boost  = clamp((strength - 85) / 15, 0, 1)      // 0 for strength<=85%, 1 at 100%
tol    = 5 - 4 * boost                          // 5 cents (<=85%) down to 1 cent (100%)

error  = note - p
goal   = clamp(error - clamp(error, -tol, tol), -115, 115) * weight
```

Base smoothing time constant `tau` depends on note age *before* the update:

| Note age (`s->age`) | Base `tau` | Musical role |
|---|---|---|
| `< 120 ms` | `120 ms` | Gentle onset; avoids snapping initial vocal attack |
| `120 .. 240 ms` | `60 ms` | Faster settle once the note is established |
| `240 .. 520 ms` | Linear `60 → 180 ms` | Gradually hands control back to the singer |
| `>= 520 ms` | `180 ms` | Slow tracking on sustained notes so vibrato breathes |

High-strength scaling and sign-reversal protection:
```text
if (age < 0.12 && shift * goal <= 0)
    shift *= exp(-dt / 0.032);                  // fast release if direction reverses during attack

tau_eff = tau * (1 - 0.75 * boost)              // up to 4x faster at strength=100%
alpha   = 1 - exp(-dt / tau_eff)
shift   = shift + alpha * (goal - shift)
age    += dt
```

### Step 4 — Geometric Ratio Ramp (`avemaria_update`)
`avemaria_update` interpolates linearly in cents from `last` (previous `s->shift`) to `s->shift` across `frames` samples, evaluating every 32nd sample (`k = 0, 32, 64, ...`). Because uniform steps in cents form a geometric progression in frequency:

```text
ratio(c) = 2^(c * strength / 120000) = exp(c * strength * ln(2) / 120000)
```

For `frames = 960`, the 30th ratio (`ratios[29]`) samples position `928` of `959`, and the next hop begins at the endpoint `s->shift`.

### Step 5 — Four-Point Cubic Hermite Interpolation (`avemaria_hermite`)

```c
float avemaria_hermite(const float *ring, unsigned edge, float t);
```

Reads a **10,000-sample circular buffer** (`ring[0..9999]`) using four wrapped samples `[a, b, c, d] = [edge-2, edge-1, edge, edge+1]` and fractional position `t ∈ [0, 1]`:

```text
y(t) = b + 0.5 * t * ( (c - a) + t * ( (2a - 5b + 4c - d) + t * (3(b - c) + d - a) ) )
```

- At `t = 0.0f`, `y(0) = b = ring[(edge - 1) mod 10000]`.
- At `t = 1.0f`, `y(1) = c = ring[edge]` (within float rounding).
- The host must provide a valid ring, `edge < 10000` and all four samples, including the sample after `edge`. Check the minimum read delay against the write position. The interpolator performs no bounds checks.

---

## 4. Tuning Parameters & Constants Reference

Every behavioral constant in [src/avemaria.c](../src/avemaria.c) and what it audibly controls:

| Constant | Value | Where | Audible / Functional Effect |
|---|---:|---|---|
| Sample rate | `44100` Hz | `analyse`, `step` | Sets period lag and `dt` |
| History window | `1920` samples (43.54 ms) | `analyse` | Periodicity analysis length (supports down to ~64 Hz) |
| Hop size | `960` samples (21.77 ms) | `step`, `avemaria_update` | Update cadence (`dt = 960 / 44100`) |
| Pitch range | `64 .. 1000` Hz | `analyse` | Valid fundamental frequency band |
| RMS floor | `0.003` (−50.5 dBFS) | `analyse` | Silence/breath rejection threshold (assumes normalized input) |
| Quality gate | `0.55` (min) / `0.80` (full) | `analyse`, `step` | Periodicity floor & linear confidence ramp (`0.55 + 0.25`) |
| Reject unlock count | `3` hops (~65 ms) | `step` | Consecutive rejected hops before clearing `valid` & `age` |
| Release time constant | `32 ms` (`0.032`) | `step` | Decay rate on rejections, pending switches, and onset reversals |
| Hysteresis margin | `25` cents | `step` | Required distance advantage for a new candidate note |
| Confirmation votes | `2` consecutive hops | `step` | Hops required to commit a note change |
| Deadband tolerance | `5 → 1` cents | `step` | Uncorrected pitch zone around target (narrows above 85%) |
| Max correction clamp | `±115` cents | `step` | Caps single-note shift magnitude |
| Note-age envelope | `120 / 60 / 60→180` ms | `step` | Onset (`<120 ms`), settle (`120–240 ms`), sustain (`240–520+ ms`) |
| Boost knee | `85% .. 100%` | `step` | Strength range that tightens tolerance and speeds `tau` up to `4×` |
| Ratio block stride | `32` samples | `avemaria_update` | Output granularity (`ceil(frames / 32)` ≤ 30 ratios) |
| Hermite ring size | `10000` samples | `avemaria_hermite` | Delay-line wrap modulus (~226.8 ms at 44.1 kHz) |

---

## 5. Porting Guide

### Adapting to Another Sample Rate or Hop Size
`src/avemaria.c` hardcodes `44100` Hz, `1920`-sample history, and `960`-sample hops to match the AVE-100. To support arbitrary sample rates (e.g. `48000` Hz):
1. Replace `44100` in `analyse` (`period = fs / hz`) and `step` (`dt = hop / fs`).
2. Scale the history buffer length proportionally (at least `2 * fs / min_hz` samples so the lowest pitch `64 Hz` has ≥1 full overlap period — e.g. `2048` samples at 48 kHz).
3. Update the `frames` upper bound, history loops, energy threshold, caller buffers and tests. Allocate at least `ceil(hop / 32)` ratios and update the public declarations.
4. Check whether the host needs a different delay duration. Keep the ring allocation and all wrap indices consistent.

### Compiler portability
`src/avemaria.c` uses `__builtin_fabs` (GCC/Clang built-in, zero `libm` dependency). If compiling with **MSVC**, replace `__builtin_fabs(x)` with a tiny inline helper `static double absd(double x) { return x < 0 ? -x : x; }` or `fabs` from `<math.h>`.

### Standalone Math Approximations
`pitch()` (range-reduced `atanh` series for `log2`) and `exponential()` (scaling-and-squaring Taylor polynomial) are accurate across their bounded domains (`64..1000 Hz`, `|x| <= 1.46`) and remove all `libm` calls for bare-metal Cortex-M7 / embedded builds. If you widen the pitch range or shift clamp dramatically, verify their domain bounds.

### Host Edge Cases to Handle
- **Key/scale changes mid-note:** `AveMaria` stores `note` but not the previous `scale`/`root`. Switching C major to C minor while holding E will keep E locked until the singer moves or pauses. If your host needs instant retargeting on key change, crossfade to dry and reset state (or explicitly clear `valid`, `waiting` and `age` together if you intend to retain the previous shift).
- **Input gain sensitivity:** The `0.003` RMS floor assumes normalized float audio (`[-1, 1]`). Quiet preamps or unnormalized buffers will trigger false rejections; hot noise floors may bypass the gate.

---

## 6. Interpolation Replay Adapter (`test/replay.c`)

[test/replay.c](../test/replay.c) is a Hermite-only adapter (no `main()`) for recorded shifter read trajectories (`left`, `right`, fractional `t`, crossfade `mix`) and per-head gains:

- Writes one input sample per frame into a 10,000-sample circular buffer.
- Consumes one `Read` record per active (`gain[h] > 0`) head, in head order (`h = 0, 1`).
- Returns the total number of `Read` records consumed.
- Performs no bounds checking; the caller must supply initialized ring history and valid indices `< 10000`.
