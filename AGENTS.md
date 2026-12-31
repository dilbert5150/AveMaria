# AGENTS.md — Guide for AI Coding Agents

This file gives AI coding agents (Codex, Claude Code, Antigravity, Cursor, etc.) the architecture, invariants, build/test commands, and clean-room rules needed to work effectively on **AveMaria**.

---

## Session startup and handoff

1. At the start of a new development thread, check the working tree and index with `git status --short`. Read the working copies of [README](README.md) and the relevant sections of [Development](docs/DEVELOPMENT.md) or [DSP](docs/DSP.md). Never assume a previous conversation is available.
2. If `docs/internal/README.md` exists, this checkout includes private workspace notes. Read its current status, handoff and workspace map before planning changes. Follow the relevant entries in its investigation index. For device work, also read the current local audit and integration guide. If the private guide is absent, use the public tree alone and do not infer device or lab access.
3. When resuming previous work, briefly state the baseline, the relevant open question and the next check. Distinguish observed results from plans. Resolve stale notes against current files and test evidence.
4. After material changes, update the existing private guide's current status with the date, decisions, checks actually run, unresolved issues and next step. Keep it short. Do not create private notes in a public-only checkout or expose private details in tracked files.

## 1. Project Summary

AveMaria is a standalone, dependency-free **C11 vocal pitch-correction controller and four-point Cubic Hermite interpolator**, originally built as an Enhanced auto-tune mode for the **Audota AVE-100** vocal pedal.

The public tree includes the standalone DSP, AVE-100 integration, local builder and WebHID tools. See [installation and offline checks](docs/INSTALL.md). Stock firmware must be supplied locally.

### Repository Map

| File | Role |
|---|---|
| `src/avemaria.h` | Public C11 API (`AveMaria` struct, scale enums, `avemaria_update`, `avemaria_hermite`) |
| `src/avemaria.c` | Complete DSP implementation (~123 lines, no `libm`, no dynamic allocation) |
| `test/test_avemaria.c` | Self-contained C11 behavioral test suite |
| `test/replay.c` | Trace replay adapter (no `main`) for A/B testing delay-line interpolation |
| `docs/DSP.md` | Full mathematical spec, state machine, tuning constants table, and porting guide |
| `docs/DEVELOPMENT.md` | Design decisions, offline measurements, listening results and hardware observations |
| `README.md` | Project scope, quickstart, mode comparison and pedal controls |

---

## 2. Hard Invariants & Non-Obvious Gotchas

Read these before editing `src/avemaria.c` or integrating it into a host:

1. **Fixed cadence (44,100 Hz / 960-sample hop):**
   - `dt = 960.0 / 44100.0` (21.77 ms) is baked into `step()` and `analyse()`.
   - Never call `avemaria_update()` once per small audio callback (16/32/64 frames). Accumulate a 1,920-sample rolling history (50% overlap), call `avemaria_update()` **once per 960 samples**, and consume the 30 returned ratios (1 per 32 samples) across callbacks.
2. **Unity ratio (`1.0`) is NOT dry bypass:**
   - A ratio of `1.0` still sends audio through the host's active pitch shifter.
   - Only a return value of `0` (`strength == 0`) signals dry bypass and clears `AveMaria` state.
   - Hosts managing a wet/dry fade should keep calling with `strength > 0` (or hold the last ratios) until the wet path is silent, *then* call with `strength == 0` to reset.
3. **No `libm`, no heap allocation, real-time safe:**
   - `src/avemaria.c` intentionally avoids `<math.h>` / `libm` and `malloc`/`free` so it drops directly into bare-metal Cortex-M7 / embedded builds.
   - `pitch()` and `exponential()` are bounded-domain approximations valid for `64 <= hz <= 1000` and `|x| <= 1.46`. If you widen pitch ranges or shift clamps, verify their accuracy bounds.
   - Portability note: `src/avemaria.c` currently uses `__builtin_fabs` (GCC/Clang). Replace with a tiny `static double absd(double x)` helper if targeting MSVC.
4. **Hysteresis & note-switch math:**
   - Switching notes requires `|p - note| > |p - candidate| + 25` cents on **two consecutive hops** for the same candidate.
   - Between adjacent semitones (100 cents apart), the switch point is **> 62.5 cents** (not 75 cents).
   - On the 1st qualifying hop, `s->shift` decays by `exp(-dt / 0.032)` and `s->age` does **not** advance.
5. **Key/scale changes do not auto-unlock a held note:**
   - `AveMaria` does not store the previous `scale` or `root`. Changing key mid-note leaves `s->note` locked until the singer moves or pauses unless the host resets state.
6. **Hermite ring buffer contract:**
   - `avemaria_hermite(ring, edge, t)` assumes a **10,000-sample** circular buffer and performs **no bounds checks** on `edge` (`0..9999`).
   - At `t = 0.0f` it returns `ring[(edge - 1) mod 10000]`; at `t = 1.0f` it returns `ring[edge]`.
7. **Argument validation vs. pitch rejection:**
   - Invalid arguments (`s == NULL`, `ratios == NULL`, `frames == 0 || frames > 960`, `root >= 12`, invalid `scale`, `strength` outside `[0, 100]` or `NaN`) return `-1` **without mutating `AveMaria`**.
   - Out-of-range `hz` (`< 64`, `> 1000`, `NaN`) or `history == NULL` are **not** argument errors — they enter the rejection/decay path and still emit decaying ratios.

---

## 3. Build & Verification Commands

Run both checks after any code change:

```sh
# 1. Build and run the behavioral test suite
cc -std=c11 -Wall -Wextra -Isrc test/test_avemaria.c src/avemaria.c -lm -o test_avemaria
./test_avemaria

# 2. Verify replay adapter compiles cleanly with strict warnings
cc -std=c11 -Wall -Wextra -fsyntax-only src/avemaria.c test/replay.c
```

### Behavioral Test Matrix
Whenever you modify algorithm logic in `src/avemaria.c`, verify all of the following cases (and add a regression test to `test/test_avemaria.c`):
- **Steady offset:** e.g. 450 Hz targeting A4 (440 Hz) at 85% (leaves ~10 cents residual) and 100% (tightens to ~1 cent tolerance).
- **Boundary wobble:** alternating 47 ↔ 53 cents above a note stays locked with zero switches.
- **Deliberate transition:** 1st qualifying hop relaxes shift without switching; 2nd consecutive hop commits new note and resets age.
- **Unvoiced / quiet input:** low RMS (`<= 0.003`) or low periodicity (`quality < 0.55`) decays shift cleanly; 3 consecutive rejections clear `valid` & `age`.
- **Bypass & re-entry:** `strength == 0` returns `0` and resets active state (ignore inactive `note` and `pending`); next non-zero call locks cleanly without stale shift.
- **Hermite boundaries:** `t = 0`, `t = 1`, wrap-around at `edge = 0, 1, 9999`, and exactness on linear ramps.

---

## 4. Clean-Room & Contribution Rules

- **Never commit** vendor files, firmware images, compiled outputs, disassembly or private recordings. Keep version-specific addresses confined to device integration and the builder. Preserve the flasher's MIT notices, identity checks and exact image hashes. Test changes with the simulator and mocks. A physical write requires separate explicit authorization.
- Keep `src/avemaria.c` self-contained, deterministic, and dependency-free.
- Separate claims clearly in PRs/docs: synthetic controller tests vs. offline audio emulation vs. physical hardware measurements.

---

## 5. High-Value Extension Ideas (Ready to Build)

If a user asks you to extend this repository, here are well-scoped tasks that fit the architecture cleanly:

1. **Configurable sample rate & hop size:** Add an optional `AveMariaConfig` (sample rate, hop frames, ring size) while preserving the zero-init 44.1 kHz / 960-sample default.
2. **Standalone WAV CLI processor:** Combine a clean-room YIN/MPM pitch detector + dual-head delay-line shifter using `avemaria_hermite` + `avemaria_update` so anyone can process `.wav` files end-to-end from the command line.
3. **Real-time plugin / WebAudio wrapper:** Wrap the controller + shifter as a CLAP/VST3 plugin or browser AudioWorklet demo.
4. **Custom scale bitmasks:** Allow arbitrary non-zero 12-bit scale masks (`1..0xfff`) for pentatonic, modal, or chord-tone tuning.
5. **Octave-error guard:** Enhance `analyse()` to compare correlation at `L` vs. `L/2` (or `2*L`) to reduce octave-jump sensitivity from imperfect pitch detectors.
6. **MSVC portability:** Replace `__builtin_fabs` in `src/avemaria.c` with a portable inline helper and add CI workflow (`.github/workflows/ci.yml`) building on Linux, macOS, and Windows.
