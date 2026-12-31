# AveMaria

*Divine intervention for imperfect vocals.*

AveMaria adds an **Enhanced** pitch-correction mode to the Audota AVE-100 vocal processor. The aim is to bring sustained notes closer to pitch while giving the singer room to slide between notes and use vibrato.

On 31 December 2026, the owner installed AveMaria v1.0, based on factory firmware V1.2.0, on one AVE-100 and confirmed that audio worked and both modes were selectable. **Stock** remains the default at power-up.

## Install AveMaria on an AVE-100

**[Build, simulate and install AveMaria v1.0](docs/INSTALL.md)** using Windows x64, Python 3.13, Zig 0.14.1 and a WebHID browser. You supply the original Audota V1.2.0 package. The build runs locally and checks the result against the hardware-tested image. No firmware images are distributed here.

The [WebHID flasher](flasher/) includes a simulator and a separate physical installer. A physical update can erase the application. Recovery after an interrupted erase is unverified.

For other audio hosts, use the standalone C11 controller and four-point cubic Hermite interpolator below. Supply your own pitch detector, pitch shifter and wet/dry routing.

## Run the standalone DSP tests

Run these commands from the repository root in a Unix-like shell with GCC or Clang.

```sh
cc -std=c11 -Wall -Wextra -Isrc test/test_avemaria.c src/avemaria.c -lm -o test_avemaria
./test_avemaria
cc -std=c11 -Wall -Wextra -fsyntax-only src/avemaria.c test/replay.c
```

The [behavioral tests](test/test_avemaria.c) use synthetic signals and link the math library. The [DSP core](src/avemaria.c) uses no heap allocation or math library. MSVC requires a [small source change](docs/DSP.md#compiler-portability).

## How Enhanced works

| Stage | Stock on AVE-100 V1.2.0 | Enhanced on AveMaria v1.0 |
|---|---|---|
| Pitch input | Factory detector | Same detector, with energy and periodicity checks |
| Note choice | Factory scale logic with note memory in chromatic mode | Two consecutive observations must favor a new note by more than 25 cents |
| Transition | Factory smoothing depends on the knob | The first vote relaxes the old correction. The second commits the new note |
| Auto Tune | Factory response curve | Up to 85%, strength scales the correction. Above 85%, the tolerance narrows and response speeds up |
| Shifter readout | Two-point linear interpolation | Four-point cubic Hermite interpolation |

For example, a steady note **40 cents sharp** at 85% strength and full confidence keeps a 5-cent tolerance. Once settled, Enhanced corrects 85% of the remaining 35 cents, leaving **10.25 cents sharp**. This predicts the controller's request. Actual output also depends on the detector and shifter.

## Integrate the library

Initialize one `AveMaria` state per voice. At 44.1 kHz, call `avemaria_update` once per 960 samples with the latest 1,920 samples and a pitch estimate. For a full hop, apply each of the 30 returned ratios for 32 samples. The host controls the wet fade and dry bypass. A ratio of `1.0` still runs the shifter.

- [Public API](src/avemaria.h) and [implementation](src/avemaria.c)
- [DSP specification, runnable example and porting guide](docs/DSP.md)
- [Development history, listening comparisons and hardware results](docs/DEVELOPMENT.md)
- [Trace replay adapter](test/replay.c) for hosts with recorded read positions and gains

## Switch modes on a pedal with AveMaria v1.0 installed

1. Select **Major** or **Minor**. The middle **KeyLearn** position disables switching.
2. Turn **Auto Tune** fully down, let the wet signal fade out and release all **KEY** buttons.
3. Hold only the **currently selected tonic KEY** for two seconds, release it and turn Auto Tune back up.

Repeat to return to Stock. Power cycling also selects Stock. Switching modes leaves the installed firmware in place.

## Contributing

Run the tests and describe the input, expected behavior and observed result. Keep vendor files, firmware, disassembly and private audio out of contributions. See [AGENTS.md](AGENTS.md) for implementation constraints and extension ideas.

Released under the [MIT License](LICENSE).

## Related Research

- Jonno Downes' [AVE-100 boot & firmware research](https://github.com/jonnosan/jtx-undocumented-midi-details/blob/6ffefd11af599ae7cf35f268bc98a4d71ac08499/ave-100/boot-and-firmware.md) helped map the platform's audio signal path.
- [AVE-100 MIDI++](https://github.com/jonnosan/ave100-midiplusplus/blob/827e7126da72092405737aa6c9efe6470fb9106e/README.md) explores MIDI pitch control on the same hardware.
- The WebHID adapter uses code from MIDI++ and [jtx-panel-kit](https://github.com/jonnosan/jtx-panel-kit/blob/0693c2a70d3d627b7edf38729a9a1d5413f0f5dd/src/install/send.ts). See the [MIT notices](flasher/LICENSE.txt).

AveMaria is an independent project and is not affiliated with Audota. The public C11 DSP library has no dependency on any of the projects above.
