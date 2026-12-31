(() => {
    'use strict';
    const el = id=>document.getElementById(id);
    const status = text=>{ el('message').textContent = text; };
    const prepare = globalThis.prepareAveTransfer;
    delete globalThis.prepareAveTransfer;
    if (!prepare) return;
    if (!window.isSecureContext || window.top!==window || !navigator.hid || !navigator.locks?.request) {
        status('Requires a secure top-level browser with WebHID and Web Locks.');
        return;
    }
    const active = ()=>document.visibilityState==='visible';
    const setup = el('setup'), choose = el('choose');
    let revision = 0, transfer, busy = false;
    setup.disabled = false;
    async function select() {
        if (busy) return;
        const id = ++revision;
        choose.disabled = true;
        transfer = null;
        el('summary').textContent = '';
        const target = el('target').value, file = el('package').files[0];
        if (!target || !file) return status('Choose an action and package.');
        const image = AveRehearsal.images[target];
        status('Verifying package…');
        try {
            if (file.size!==640+512*image.blocks) throw Error('Wrong package size.');
            const prepared = await prepare(target,new Uint8Array(await file.arrayBuffer()));
            if (id!==revision) return;
            const action = target==='stock' ? 'Restore Stock 1.2.0' : 'Flash AveMaria v1.0';
            el('start').textContent = action;
            el('summary').textContent = action+' · '+image.blocks+' blocks\nSHA-256 '+image.hash;
            transfer = prepared;
            choose.disabled = false;
            status('Package verified. Identification only until confirmed.');
        } catch(e) { if (id===revision) status(e.message); }
    }
    el('target').onchange = el('package').onchange = select;
    async function confirm(left) {
        const panel = el('confirmation'), start = el('start');
        panel.hidden = false;
        start.disabled = false;
        status('Identity verified. Confirmation expires in 60 seconds.');
        let timer;
        try {
            return await Promise.race([
                left.then(()=>'Device disconnected before Start.'),
                new Promise(resolve=>{
                    timer = setTimeout(()=>resolve('Confirmation expired before Start.'),60000);
                    start.onclick = ()=>{ if (active()) resolve(true); };
                    el('cancel').onclick = ()=>resolve('Cancelled before Start.');
                })
            ]);
        } finally {
            clearTimeout(timer);
            panel.hidden = true;
            start.disabled = true;
            start.onclick = el('cancel').onclick = null;
        }
    }
    function verify() {
        const checks = ['boot','audio','usb'].map(el);
        const pass = el('pass');
        const ready = ()=>checks.every(c=>c.checked);
        el('checks').hidden = false;
        pass.disabled = true;
        for (const c of checks) {
            c.checked = false;
            c.onchange = ()=>{ pass.disabled = !ready(); };
        }
        return new Promise(resolve=>{
            pass.onclick = ()=>{ if (ready()) resolve(true); };
            el('fail').onclick = ()=>resolve(false);
        });
    }
    const warn = event=>{ event.preventDefault(); event.returnValue = ''; };
    choose.onclick = async ()=>{
        if (busy || !transfer || !active()) return;
        busy = setup.disabled = choose.disabled = true;
        let reopen = false;
        window.addEventListener('beforeunload',warn);
        try {
            await navigator.locks.request('ave100-transfer',{mode:'exclusive',ifAvailable:true},async lock=>{
                if (!lock) {
                    reopen = true;
                    throw Error('Another tab owns the session. No USB access.');
                }
                status('Waiting for selection…');
                const result = await transfer(navigator.hid,{status,active,confirm});
                if (result.preOpen) {
                    reopen = true;
                    status('Selection stopped. '+result.why);
                    return;
                }
                const info = result.confirmed+' blocks confirmed. '+
                    (result.forgotten?'Permission removed. ':'Check browser HID permissions. ');
                if (!result.closed) {
                    status(info+result.why+' Session locked. Do not retry.');
                    await new Promise(()=>{}); // Hold until the document closes.
                }
                if (result.is!=='done' && !result.restartAmbiguous) {
                    reopen = !result.started;
                    status(info+result.why+(result.started?' Start attempted. Keep power connected. Do not retry automatically.':' No Start sent.'));
                    return;
                }
                status(info+(result.restartAmbiguous
                    ? result.why+' Verify operation below.'
                    : 'Restart sent. Bootloader disconnected. Verify operation below.'));
                const ok = await verify();
                reopen = ok;
                el('checks').hidden = true;
                status(info+(ok?'Operator confirmed startup, audio and USB audio'+(result.restartAmbiguous?' after ambiguous Restart disconnect.':'.')+' Installed version not read back.':
                    'Restart verification failed or uncertain. Stop and review recovery.'));
            });
        } catch(e) { status('Session stopped. '+e.message); }
        finally {
            window.removeEventListener('beforeunload',warn);
            if (reopen) busy = setup.disabled = choose.disabled = false;
        }
    };
})();
