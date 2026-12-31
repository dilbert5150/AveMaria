# Build and install AveMaria v1.0

[Overview](../README.md) · [Hardware results](DEVELOPMENT.md#what-ran-on-hardware)

This procedure targets **Audota AVE-100, Stock V1.2.0, bootloader B1.0.0**. One unit has booted and passed audio after installation. The flasher checks the bootloader identity but cannot read back the installed application or back up your settings. An interrupted update may require service.

## 1. Prepare Windows x64

- Download the repository ZIP from GitHub and extract it to a writable folder, or clone the repository. Open PowerShell in the folder containing `README.md`.
- Install [Python 3.13 x64](https://www.python.org/downloads/windows/) with the Windows `py` launcher and pip. The commands below install Zig 0.14.1 in a local virtual environment. No separate ARM compiler or Python audio libraries are needed.
- Use desktop Edge or Chrome with WebHID and Web Locks enabled. Node.js 24 is optional for automated tests.
- Get **AVE-100 update for win V1.2.0** from [Audota → Downloads](https://en.audota.com/products/ave-100). Install the Windows updater to obtain its original `Firmware\AVE_100.mr`. Keep the complete installation for recovery. Close the updater.

## 2. Build locally

Start with a fresh checkout. Run each command separately and stop on any error. Adjust the source path if you installed Audota elsewhere.

```powershell
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --only-binary=:all: ziglang==0.14.1
New-Item -ItemType Directory -Path lab\data
Copy-Item 'C:\Program Files (x86)\Audota\AVE-100 Update\Firmware\AVE_100.mr' lab\data\stock.mr
.\.venv\Scripts\python.exe lab\build_app.py --firmware
```

For repeat builds run only the last command. The builder checks Stock, compiles the controller and device hooks, links them into a local copy of the application and verifies both the application and final package. It refuses to overwrite a different package. Keep both files local.

| Action | File | SHA-256 |
|---|---|---|
| Install AveMaria v1.0 | `out/AveMaria-v1.0/Firmware/AVE_100.mr` | `fe132251600acc3b10b305554bccbce0189a2b80f6aacb1ed07de99e330880f8` |
| Restore Stock 1.2.0 | `lab/data/stock.mr` | `bb66c171519dc0026136fc1630ef0ce9bf934d41085769de4e67d899dad03687` |

If a hash differs, check the original installer version, source revision and Zig version. Do not edit the allowlist. Modified builds are intentionally rejected.

## 3. Rehearse both transfers

From the repository root, serve only the flasher directory. Leave PowerShell open.

```powershell
.\.venv\Scripts\python.exe -m http.server 8765 --bind 127.0.0.1 --directory flasher
```

Open [the simulator](http://127.0.0.1:8765/simulation.html) in a browser tab. Select the generated MR and click **Simulate AveMaria v1.0**. Expect 921 confirmed blocks and a virtual restart. Select `stock.mr` and click **Simulate Stock 1.2.0 restore**. Expect 911 blocks. The simulator uses a virtual device. Close the tab after both pass.

## 4. Install on the pedal

1. Record your settings and check normal panel operation, audio and USB audio before updating. Use stable power and a direct USB data cable. Prevent computer sleep. Close other updaters and flasher tabs. Connect only one AVE-100.
2. Open [the physical installer](http://127.0.0.1:8765/physical.html) in its own tab. Choose **Install AveMaria v1.0** and select the generated MR. Check the displayed hash and block count against the table and rehearsal.
3. With USB disconnected, power on the pedal while holding **Anti-Feedback + Recorder**, then connect USB as described by [Audota](https://en.audota.com/products/ave-100). Never use C+B for this procedure.
4. Click **Connect** and choose the AVE-100. Identification must show mode B and B1.0.0 in all three fields. Stop on any mismatch. You can still cancel here.
5. **Flash AveMaria v1.0 can erase the application.** Confirm within 60 seconds only if the selected device and package are correct. Leave power, USB and the browser tab undisturbed through restart.
6. Verify startup, panel response, audio and USB audio on the same unit before confirming the checkboxes. Choose **Failed or uncertain** if any check fails. A disconnect alone proves nothing about boot success.
7. Stock starts by default. [Switch to Enhanced](../README.md#switch-modes-on-a-pedal-with-avemaria-v10-installed) to test correction. The ring and PITCH pad appeared white on the tested unit. After verification, close the page and stop the server with Ctrl+C.

## Restore Stock or handle a failure

For a planned return to factory firmware on a working unit, repeat the rehearsal and installation with **Restore Stock 1.2.0** and `lab/data/stock.mr`. Confirm 911 blocks. Selecting Stock on the pedal only changes the algorithm. Physical restoration on the project unit remains unverified.

If a transfer stalls, the page reports a locked session, or restart is uncertain, preserve the displayed error, block count and LED state. Keep power connected. Do not retry, resume or power-cycle blindly. Contact Audota support before further writes. A Stock MR cannot recover a damaged bootloader or restore unit-specific settings.

## Optional automated tests

After building, run these from the repository root with Node.js 24. They use local files and mock devices, including the physical page tests.

```powershell
node test/test_flasher.cjs
node test/test_diagnostic.cjs
node test/test_physical.cjs
```
