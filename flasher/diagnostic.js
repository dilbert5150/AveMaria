// AVE-100 identification only. Keep this page independent of the firmware sender.
(() => {
    'use strict';
    const button = document.getElementById('identify');
    const result = document.getElementById('result');
    const hid = navigator.hid;
    const vendorId = 0x34db, productId = 0xf000;
    const show = message => { result.textContent = message; };
    if (!hid || !window.isSecureContext || window.top !== window) {
        show('Open this page directly in desktop Chrome or Edge in a secure context with WebHID enabled.');
        return;
    }

    if (typeof navigator.locks?.request !== 'function') {
        show('Identification disabled. Web Locks are required for exclusive access.');
        return;
    }

    function validReport(reports) {
        return reports?.length === 1 && reports[0].reportId === 0 &&
            Array.isArray(reports[0].items) &&
            reports[0].items.reduce((bits,item)=>bits+(item.reportCount??0)*(item.reportSize??0),0) === 512;
    }
    function matches(d) {
        return d.vendorId === vendorId && d.productId === productId &&
            d.collections?.length === 1 && validReport(d.collections[0].inputReports) &&
            validReport(d.collections[0].outputReports);
    }
    function identity(event) {
        const {data,reportId} = event;
        const r = new Uint8Array(data.buffer,data.byteOffset,data.byteLength);
        if (reportId !== 0 || r.length !== 64 || r[0] !== 62 || r[1] !== 0xaa ||
            r[2] !== 0x55 || r[3] !== 56 || r[4] !== 0 || r[5] !== 1)
            throw Error('Unexpected identity report.');
        let crc = 0;
        for (const byte of r.subarray(3,61)) {
            crc ^= byte << 8;
            for (let bit=0; bit<8; bit++)
                crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
        }
        if ((crc ^ 0xffff) !== data.getUint16(61)) throw Error('Response CRC failed.');
        const field = (start,size)=>String.fromCharCode(...r.subarray(start,start+size)).split('\0')[0].replace(/[^\x20-\x7e]/g,'?');
        const model = field(6,32), mode = field(59,2);
        const versions = [38,45,52].map(i=>field(i,7));
        const ok = model === 'AVE-100' && mode === 'B' && versions.every(v=>v === 'B1.0.0');
        return [ok ? 'Known bootloader identified.' : 'Unrecognized identity. Stop here.',
            'USB 34DB:F000 · 64-byte HID · CRC passed',
            'Model: '+model, 'Mode: '+mode, 'Bootloader: '+versions.join(' / ')].join('\n');
    }

    function within(promise,ms,message='USB timeout.') {
        let timer;
        return Promise.race([
            promise,
            new Promise((_,reject)=>{ timer = setTimeout(()=>reject(Error(message)),ms); })
        ]).finally(()=>clearTimeout(timer));
    }

    async function probe(device) {
        let phase = 'wake', fail, accept, error;
        const failure = new Promise((_,reject)=>{ fail = message=>{
            if (error) return;
            error = Error(message);
            reject(error);
        }; });
        const reply = new Promise(resolve=>{ accept = resolve; });
        const disconnected = e=>{ if (e.device === device) fail('Device disconnected.'); };
        const received = e=>{
            if (phase !== 'query') return fail('Unsolicited or duplicate report.');
            phase = 'received';
            accept(e);
        };
        async function wait(promise,ms) {
            const value = await within(Promise.race([promise,failure]),ms);
            if (error) throw error;
            return value;
        }
        hid.addEventListener('disconnect',disconnected);
        device.addEventListener('inputreport',received);
        try {
            // Fixed unnumbered reports only. No caller-supplied payloads.
            const wake = new Uint8Array(64);
            wake.set([6,0,0,0,0,255,255]);
            await wait(device.sendReport(0,wake),5000);
            const query = new Uint8Array(64);
            query.set([8,170,85,2,0,0,0,18,151]);
            phase = 'query';
            await wait(device.sendReport(0,query),5000);
            return identity(await wait(reply,2000));
        } finally {
            hid.removeEventListener('disconnect',disconnected);
            device.removeEventListener('inputreport',received);
        }
    }

    let release, pageLocked = false;
    async function finish(device,opened,message) {
        if (opened) {
            try {
                await within(device.close(),2000,'Close timeout.');
                message += '\nConnection closed.';
            } catch {
                pageLocked = true;
                message += '\nClose failed. Retry locked. Close this tab and check the connection.';
            }
        }
        try {
            if (typeof device.forget !== 'function') throw Error('unsupported');
            await within(device.forget(),1000);
            message += '\nBrowser confirmed permission removal.';
        } catch {
            message += '\nPermission removal unconfirmed. Check HID permissions in browser settings.';
        }
        show(message);
        if (!pageLocked) release();
    }

    button.disabled = false;
    async function identify() {
        let device, opened = false, message;
        try {
            show('Waiting for device selection…');
            const selected = await hid.requestDevice({filters:[{vendorId,productId}]});
            if (!selected.length) throw Error('Selection cancelled.');
            const compatible = selected.filter(matches);
            if (compatible.length !== 1) throw Error('Select exactly one compatible 64-byte Bootloader interface.');
            const candidate = compatible[0];
            if (candidate.opened) throw Error('Device already open. Close other clients.');
            device = candidate;
            // A deadline cannot cancel open(). Keep ownership until it settles.
            const opening = device.open();
            const deadline = Error('USB timeout.');
            let timer;
            try {
                await Promise.race([opening,new Promise((_,reject)=>{
                    timer = setTimeout(()=>reject(deadline),5000);
                })]);
            } catch (e) {
                if (e !== deadline) throw e;
                const reason = 'Identification stopped. USB timeout.';
                show(reason+' Open pending. Retry locked. Permission removal unconfirmed.');
                opening.then(()=>finish(device,true,reason),()=>finish(device,false,reason));
                return;
            } finally { clearTimeout(timer); }
            opened = true;
            show('Connected · reading bootloader identity…');
            message = await probe(device);
        } catch (e) {
            message = 'Identification stopped. '+e.message;
        }
        if (device) return finish(device,opened,message);
        show(message+' No permission change requested by cleanup. Check browser HID permissions.');
        release();
    }
    button.onclick = async ()=>{
        if (button.disabled || pageLocked) return;
        button.disabled = true;
        try {
            await navigator.locks.request('ave100-transfer',{mode:'exclusive',ifAvailable:true},async lock=>{
                if (!lock) throw Error('Another tab owns the session.');
                const cleanup = new Promise(resolve=>{ release = resolve; });
                try {
                    await identify();
                    await cleanup;
                } finally { release = null; }
            });
        } catch(e) {
            show('Identification stopped. '+e.message);
        } finally {
            if (!pageLocked) button.disabled = false;
        }
    };
})();
