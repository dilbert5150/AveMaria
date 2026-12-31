# Developing Enhanced for the AVE-100

[Project overview](../README.md) | [DSP specification](DSP.md)

The project started with a listening question. Could the AVE-100 pull a sustained note into tune without dragging a slide back toward the previous note? A second problem emerged during listening. Even when the tuning sounded right, the processed voice seemed to lose some of its brightness.

Those two observations led to separate experiments. We tested the controller by looking at the corrections it requested. To compare interpolators, we held the shifter's read positions and gains fixed and changed how it reconstructed each sample.

## Establishing the Stock baseline

We studied selected functions from the AVE-100 V1.2.0 audio path with an offline instruction interpreter and Unicorn ARM emulation. The model covered pitch detection, scale selection, smoothing and moving read heads. It reproduced only part of the device's input filtering, scheduling and mixing.

Two findings changed the design.

- **Stock remembers notes.** A nearest-note reference switched targets 91 times in 92 observations alternating between 47 and 53 cents above C. The emulated factory chromatic selector could hold its previous choice across that boundary. The more useful test was what happened when the singer actually moved on.
- **The Auto Tune knob changes response time.** The factory control path changes smoothing coefficients. Modeling the knob as a wet/dry control alone gave misleading predictions about how quickly Stock would settle.

The public [behavioral suite](../test/test_avemaria.c) exercises Enhanced with 20 alternating observations and then two at 70 cents above C. The longer reference experiment and factory emulation used private tools.

## From a pitch estimate to a correction

Enhanced 2.0 kept the factory detector in the pedal. It reports a pitch every 960 samples at 44.1 kHz. The controller checks the most recent 1,920 samples for energy and periodicity before trusting that estimate.

A quiet or weakly periodic window lets the previous correction decay. Three rejected windows release the held note. A periodic sound can still pass this check even if it comes from another instrument or the detector has chosen the wrong octave.

For a new target to win, it must be more than 25 cents closer than the current note twice in a row. Between adjacent semitones, the first vote becomes possible just beyond 62.5 cents. That vote immediately relaxes the old correction. Returning to the original note cancels the vote.

Once a note locks, the smoothing time constant starts at 120 ms, drops to 60 ms after the attack and gradually rises to 180 ms on sustained notes. This slows the response to vibrato without explicitly identifying vibrato.

**Enhanced 2.1** kept the 2.0 response through 85% strength. From 85% to 100%, the tolerance falls from 5 cents to 1 cent and the time constants fall to a quarter of their base values. This gives the top of the knob a tighter response. The second integration revision of Enhanced 2.1 became **AveMaria v1.0**.

## Comparing interpolation on a vocal recording

A listener preferred E-flat major over D major for the test performance. We used E-flat major and 85% strength for the interpolation comparison, replaying the same head positions, crossfade weights and gains for all four renders.

The table reports the change in band power relative to the dry recording, in dB. We summed Welch power spectral density estimates over each band using 4,096-sample segments across the full 36.1-second recording, without gain matching for this measurement.

| Interpolator | 150 Hz to 4 kHz | 4 to 8 kHz | 8 to 12 kHz | 12 to 16 kHz |
|---|---:|---:|---:|---:|
| Linear, 2 samples | -0.33 | -2.32 | -3.22 | -4.24 |
| **Cubic Hermite, 4 samples** | **-0.32** | **-1.89** | **-2.34** | **-2.88** |
| Lagrange, degree 5, 6 samples | -0.32 | -1.85 | -2.19 | -2.67 |
| Blackman-windowed sinc, 32 samples | -0.32 | -1.84 | -2.07 | -1.95 |

Hermite retained 1.36 dB more energy than linear interpolation in the highest band. The listener slightly preferred Hermite to linear in an A/B comparison with the algorithm names hidden. In a randomized four-way comparison, the three higher-order alternatives were hard to distinguish. Differences during pauses were very small, so the perceived loss of air in pauses remains unexplained.

Hermite fit the available delay in this trace. The sinc implementation needed up to 12 additional samples of lookahead, about 0.27 ms at 44.1 kHz. These observations informed the choice of Hermite. We did not measure relative CPU cost on the pedal.

The public [replay adapter](../test/replay.c) applies Hermite to caller-supplied traces. Reproducing the table requires the private recording, traces and alternative interpolators.

## What ran on hardware

On 31 December 2026 the owner installed AveMaria v1.0 on one AVE-100. The unit booted, passed audio and switched between Stock and Enhanced in both directions. The owner preferred Enhanced and found it close to the offline renders. The Auto Tune ring and PITCH pad appeared white despite an orange setting.

The device integration supplies the detector, shifter, panel controls and wet/dry fade. The host keeps the wet signal running through the fade before resetting correction state. The public controller cannot perform that routing on its own.

The hardware test established basic operation on one unit. Pitch accuracy, end-to-end latency, CPU headroom with multiple effects, long-term USB audio stability and recovery after an interrupted update remain unverified on that unit.

## Open questions

- How much of the remaining change in timbre comes from passing through the shifter at unity ratio?
- How quickly should the controller retarget a held note when the key changes?
- Can an octave check reduce detector errors without rejecting rough vocals?

See the [implementation guide](../AGENTS.md) for additional development ideas.
