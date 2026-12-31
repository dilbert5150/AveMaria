'use strict';
const byId = id => document.getElementById(id);
const {images,rehearse} = globalThis.AveRehearsal;
const file = byId('file'), bar = byId('bar'), statusText = byId('status');
let controller, locked = false;
function controls() {
    file.disabled = locked || !!controller;
    byId('stop').disabled = !controller;
    for (const target of Object.keys(images)) byId(target).disabled = file.disabled || !file.files.length;
}
file.onchange = () => {
    bar.value = 0;
    statusText.textContent = file.files.length ? 'Select the intended image to verify and simulate.' : 'Waiting for a file.';
    controls();
};
byId('stop').onclick = () => {
    if (!byId('stop').disabled) controller?.abort();
};
async function run(target) {
    if (locked || controller || !file.files.length) return;
    controller = new AbortController();
    controls();
    bar.value = 0;
    bar.max = images[target].blocks;
    statusText.textContent = 'Checking the selected file…';
    try {
        const input = file.files[0];
        if (input.size !== 640 + 512*bar.max) throw new Error('File size does not match the selected firmware.');
        const bytes = new Uint8Array(await input.arrayBuffer());
        const simulate = () => rehearse(target,bytes,{
            signal:controller.signal,
            onStart() {
                byId('stop').disabled = true;
                statusText.textContent = 'Starting virtual transfer. Cancellation disabled.';
            },
            progress(n,total) {
                bar.value = n;
                statusText.textContent = 'Virtual device confirmed '+n+' / '+total+' blocks.';
            }
        });
        const locks = globalThis.navigator?.locks;
        const result = locks ? await locks.request('ave100-transfer',{ifAvailable:true},lock => {
            if (!lock) throw new Error('Another tab is running a transfer.');
            return simulate();
        }) : await simulate();
        locked = !!result.locked;
        statusText.textContent = result.is === 'done'
            ? 'Simulation passed. '+result.log.blocks+' blocks confirmed. Virtual restart completed. No USB activity.'
            : (result.stopped ? 'Simulation stopped. ' : 'Simulation failed. ')+result.why+
              (result.written ? ' Start attempted. '+result.confirmed+' / '+bar.max+' blocks confirmed. Virtual restart '+(result.log.restart?'sent.':'not sent.') : '');
    } catch (error) {
        statusText.textContent = 'Simulation failed. '+error.message;
    } finally {
        controller = null;
        controls();
    }
}
for (const target of Object.keys(images)) {
    byId(target+'Hash').textContent = images[target].hash;
    byId(target).onclick = () => run(target);
}
controls();
