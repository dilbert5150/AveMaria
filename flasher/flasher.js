// Adapted from Jonno Downes' MIDI++ and jtx-panel-kit. See LICENSE.txt.
(() => {
'use strict';
const sleep = (ms)=>new Promise((resolve)=>setTimeout(resolve, ms));
const later = (fn, ms)=>{
    const timer = setTimeout(fn, ms);
    return ()=>clearTimeout(timer);
};
async function sha256(bytes) {
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x)=>x.toString(16).padStart(2, "0")).join("");
}
class WireError extends Error {
    name = "WireError";
}
function within(p, ms) {
    return new Promise((ok, no)=>{
        const cancel = later(()=>ok(null), ms);
        p.then((v)=>(cancel(), ok(v)), (e)=>(cancel(), no(e)));
    });
}
const validReport = (reports, bytes)=>reports?.length === 1 && reports[0].reportId === 0 &&
    Array.isArray(reports[0].items) &&
    reports[0].items.reduce((n, i)=>n + (i.reportSize ?? 0) * (i.reportCount ?? 0), 0) === bytes * 8;
const matchesUnit = (d, unit)=>d.vendorId === unit.vendorId && d.productId === unit.productId &&
    d.collections?.length === 1 &&
    validReport(d.collections[0].inputReports, unit.report) &&
    validReport(d.collections[0].outputReports, unit.report);
async function openHid(hid, unit, gone) {
    let all;
    try {
        all = await hid.requestDevice({
            filters: [
                {
                    vendorId: unit.vendorId,
                    productId: unit.productId
                }
            ]
        });
    } catch (e) {
        throw new WireError(`The browser refused USB: ${e.message}`);
    }
    if (!all.length) return null;
    const compatible = all.filter((x)=>matchesUnit(x, unit));
    if (!compatible.length) throw new WireError(unit.words.other);
    if (compatible.length !== 1) throw new WireError("Select a single Bootloader interface.");
    const d = compatible[0];
    if (d.opened) throw new WireError(unit.words.taken);
    try {
        await d.open();
    } catch (e) {
        throw new WireError(`${unit.words.taken} (${e.message})`);
    }
    return hidWire(d, hid, unit.sendMs, gone);
}
function hidWire(d, hid, sendMs, away) {
    const queue = [];
    let shut = false, gone = false, badReport = false, wake = null, closing = null;
    const heard = (e)=>{
        if (e.reportId !== 0) {
            badReport = true;
            wake?.();
            return;
        }
        queue.push(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength).slice());
        wake?.();
    };
    const left = (e)=>{
        if (e.device !== d) return;
        gone = true;
        wake?.();
        away?.();
    };
    d.addEventListener("inputreport", heard);
    hid.addEventListener("disconnect", left);
    const open = ()=>{
        if (gone) throw new WireError("The unit was unplugged or switched off.");
        if (badReport) throw new WireError("The unit sent something that isn't its update mode's.");
        if (shut) throw new WireError("The connection is closed.");
    };
    const close = ()=>closing ??= (async ()=>{
        shut = true;
        d.removeEventListener("inputreport", heard);
        hid.removeEventListener("disconnect", left);
        wake?.();
        try {
            return await within(d.close().then(()=>true), sendMs) === true;
        } catch { return false; }
    })();
    return {
        get waiting () {
            return badReport ? 1 : queue.length;
        },
        async send (bytes) {
            open();
            const went = d.sendReport(0, new Uint8Array(bytes)).then(()=>true, (e)=>{
                open();
                throw new WireError(`The USB connection broke off. (${e.message})`);
            });
            if (!await within(went, sendMs)) {
                void close();
                throw new WireError("The unit has stopped taking messages.");
            }
        },
        async receive (ms) {
            open();
            if (!queue.length) {
                await within(new Promise((ok)=>wake = ok), ms);
                wake = null;
                open();
            }
            const got = queue.shift();
            if (got) return got;
            void close();
            return null;
        },
        close
    };
}
const failed = (why, o = {})=>({
        is: "failed",
        confirmed: 0,
        written: false,
        stopped: false,
        why,
        ...o
    });
const NOT_OURS = "The page's file isn't one it knows. Nothing was sent.";
async function checked(image, allowed) {
    const copy = new Uint8Array(image);
    return allowed.includes(await sha256(copy)) ? copy : null;
}
async function sendBlocks(w, given, p, { progress, signal, onStart } = {}) {
    const image = await checked(given, p.allowed);
    if (!image) return failed(NOT_OURS);
    let sent = 0, confirmed = 0, begun = false;
    const end = (why, stopped = false)=>{
        const keepOn = p.keepOnFrom !== undefined && sent > p.keepOnFrom && confirmed < p.blocks;
        return failed(why, {
            confirmed,
            written: sent > p.firstWritten || begun && !!p.startWrites,
            stopped,
            ...keepOn ? {
                keepOn
            } : {}
        });
    };
    const answer = async (ms, to)=>{
        const a = await w.receive(ms);
        return a ? p.refusal(a, to) : p.silent;
    };
    const rest = ()=>p.pauseMs ? sleep(p.pauseMs) : null;
    try {
        if (signal?.aborted) return end("Stopped before anything was sent.", true);
        const not = await p.ready(w);
        if (not) return end(not);
        onStart?.();
        if (signal?.aborted) return end("Stopped before anything was sent.", true);
        // Start can erase the application. Only transfer faults may halt us from here.
        begun = true;
        await w.send(p.start);
        const no = await answer(p.startMs, "start");
        if (no) return end(no);
        await rest();
        for(let n = 0; n < p.blocks; n++){
            const parts = p.block(image, n);
            sent = n + 1;
            for (const m of parts)await w.send(m);
            const why = await answer(p.blockMs(n), n);
            if (why) return end(why);
            confirmed++;
            try { progress?.(confirmed, p.blocks); }
            catch { progress = null; } // A display failure must not interrupt a transfer.
            await rest();
        }
        const ended = await p.finish?.(w);
        return ended ? end(ended, !!signal?.aborted) : {
            is: "done",
            confirmed
        };
    } catch (e) {
        if (e instanceof WireError) return end(e.message);
        throw e;
    }
}
const HEADER = 0x280, BLOCK = 512, STOCK_BLOCKS = 911, OUR_BLOCKS = 921, STOCK_LENGTH = HEADER + BLOCK * STOCK_BLOCKS;
const ADDRESS = 0x00800080;
const MOST = 1023;
const WAKE = Uint8Array.of(0, 0, 0, 0, 0xff, 0xff);
const LOADER = "B1.0.0";
const START_MS = 80_000, BLOCK_MS = 20_000, SURPLUS_MS = 500;
const HID = {
    vendorId: 0x34db,
    productId: 0xf000,
    report: 64,
    sendMs: 5000,
    words: {
        other: "That is the unit's other channel. Press the button again and choose the other \"Bootloader\" entry.",
        taken: "The unit is there, but another program has it. Close Audota's updater and any other copy of this page."
    }
};
function crc(bytes) {
    let c = 0;
    for (const b of bytes){
        c ^= b << 8;
        for(let i = 0; i < 8; i++)c = (c & 0x8000 ? c << 1 ^ 0x1021 : c << 1) & 0xffff;
    }
    return c ^ 0xffff;
}
const u32 = (v)=>[
        v & 255,
        v >>> 8 & 255,
        v >>> 16 & 255,
        v >>> 24 & 255
    ];
function frame(payload) {
    const body = Uint8Array.of(payload.length & 255, payload.length >> 8, ...payload), c = crc(body);
    return Uint8Array.of(0xaa, 0x55, ...body, c >> 8, c & 255);
}
function reports(bytes) {
    const out = [];
    for(let i = 0; i < bytes.length; i += 63){
        const part = bytes.subarray(i, i + 63), r = new Uint8Array(64);
        r[0] = part.length;
        r.set(part, 1);
        out.push(r);
    }
    return out;
}
function inside(payload, blocks) {
    if (payload[0] !== 4) return;
    const n = (((payload[1] ?? 0) | (payload[2] ?? 0) << 8 | (payload[3] ?? 0) << 16 | (payload[4] ?? 0) << 24) >>> 0) - ADDRESS;
    if (!(Number.isInteger(blocks) && blocks <= MOST && payload.length === 5 + BLOCK && n >= 0 && n < blocks)) throw new WireError("A block outside the image was held back.");
}
class Loader {
    hid;
    blocks = 0;
    constructor(hid){
        this.hid = hid;
    }
    quiet() {
        if (this.hid.waiting) throw new WireError("The unit sent something that was not asked for.");
    }
    async raw(bytes) {
        this.quiet();
        for (const r of reports(bytes))await this.hid.send(r);
    }
    async send(payload) {
        inside(payload, this.blocks);
        await this.raw(frame(payload));
    }
    async receive(ms) {
        let got = [];
        const end = performance.now() + ms;
        for(;;){
            const r = await this.hid.receive(Math.max(0, end - performance.now()));
            if (!r) {
                if (got.length) throw new WireError("The unit's answer broke off part way.");
                return null;
            }
            const size = r[0] ?? 0;
            if (r.length !== 64 || size < 1 || size > 63) throw new WireError("The unit sent something that isn't its update mode's.");
            got = got.concat([
                ...r.subarray(1, 1 + size)
            ]);
            if (got[0] !== 0xaa || got.length > 1 && got[1] !== 0x55) throw new WireError("The unit's answer isn't one of its update mode's.");
            if (got.length < 4) continue;
            const n = (got[2] ?? 0) | (got[3] ?? 0) << 8;
            if (got.length < n + 6) continue;
            if (got.length > n + 6) throw new WireError("The unit's answer has more in it than it says.");
            if (crc(Uint8Array.from(got.slice(2, n + 4))) !== ((got[n + 4] ?? 0) << 8 | (got[n + 5] ?? 0))) throw new WireError("The unit's answer arrived damaged.");
            return Uint8Array.from(got.slice(4, n + 4));
        }
    }
    close() {
        return this.hid.close();
    }
}
const text = (b)=>(String.fromCharCode(...b).split("\0")[0] ?? "").replace(/[^\x20-\x7e]/g, "?");
async function who(w) {
    await w.send(Uint8Array.of(0, 0));
    const p = await w.receive(2000);
    if (!p) return "The unit doesn't answer.";
    if (p.length !== 56 || p[0] !== 1) return "The unit answered something else than expected.";
    const name = text(p.subarray(1, 33)), mode = text(p.subarray(54, 56)), versions = [
        33,
        40,
        47
    ].map((i)=>text(p.subarray(i, i + 7)));
    if (name !== "AVE-100") return `This is not an AVE-100 (it says "${name}").`;
    if (mode !== "B") return "The unit is not in update mode.";
    if (versions.some((v)=>v !== LOADER)) return `Its update mode is one this page has never seen (${versions.join(", ")}).`;
    return null;
}
async function greet(w) {
    try {
        await w.raw(WAKE);
        return await who(w);
    } catch (e) {
        if (e instanceof WireError) return e.message;
        throw e;
    }
}
const same = (a, ...b)=>a.length === b.length && b.every((v, i)=>v === a[i]);
const answered = (a)=>`The unit answered ${[
        ...a.subarray(0, 8)
    ].map((b)=>b.toString(16).padStart(2, "0")).join(" ")}, which is not a yes.`;
async function install(w, image, target, watch = {}) {
    const blocks = (image.length - HEADER) / BLOCK;
    if (!Object.hasOwn(IMAGES, target) || blocks !== IMAGES[target].blocks) return {
        is: "failed",
        confirmed: 0,
        written: false,
        stopped: false,
        why: "The page's file isn't one it knows. Nothing was sent."
    };
    const plan = {
        allowed: [
            IMAGES[target].hash
        ],
        ready: who,
        startWrites: true,
        firstWritten: 0,
        pauseMs: 0,
        start: Uint8Array.of(2, 0, ...u32(ADDRESS), ...u32(BLOCK * blocks)),
        startMs: START_MS,
        blocks,
        blockMs: ()=>BLOCK_MS,
        block: (d, n)=>[
                Uint8Array.of(4, ...u32(ADDRESS + n), ...d.subarray(HEADER + n * BLOCK, HEADER + (n + 1) * BLOCK))
            ],
        refusal: (a, to)=>(to === "start" ? same(a, 3, 1) : same(a, 5, 1)) ? null : answered(a),
        silent: "The unit stopped answering.",
        finish: async ()=>{
            await sleep(SURPLUS_MS);
            w.quiet();
            watch.onRestart?.();
            await w.send(Uint8Array.of(0xff, 0));
            return null;
        }
    };
    w.blocks = blocks;
    try {
        return await sendBlocks(w, image, plan, watch);
    } finally{
        w.blocks = 0;
    }
}

// The rehearsal always uses an in-memory device.
const IMAGES = Object.freeze({
    enhanced: Object.freeze({blocks: OUR_BLOCKS, hash: 'fe132251600acc3b10b305554bccbce0189a2b80f6aacb1ed07de99e330880f8'}),
    stock: Object.freeze({blocks: STOCK_BLOCKS, hash: 'bb66c171519dc0026136fc1630ef0ce9bf934d41085769de4e67d899dad03687'})
});

function virtualHid(image, fault, log) {
    const bus = new EventTarget();
    const device = new EventTarget();
    const bytes = fault === 'channel' ? 1024 : 64;
    const descriptor = [{reportId:0, items:[{reportSize:8, reportCount:bytes}]}];
    let pending = [], queries = 0;
    function emit(report, reportId = 0) {
        const event = new Event('inputreport');
        event.data = new DataView(report.buffer);
        event.reportId = reportId;
        device.dispatchEvent(event);
    }
    function reply(payload) {
        const packet = frame(payload);
        for (const report of reports(packet)) emit(report);
    }
    function requireFrame(ok) {
        if (!ok) throw new Error('Virtual device rejected the transfer sequence.');
    }
    Object.assign(device, {
        vendorId: 0x34db, productId: 0xf000, opened: fault === 'busyHid',
        collections: [{
            inputReports: fault === 'asymmetric' ? [{reportId:0, items:[{reportSize:8, reportCount:1024}]}] : descriptor,
            outputReports: descriptor
        }],
        async open() { device.opened = true; },
        async close() {
            if (fault === 'closeHang') return new Promise(()=>{});
            if (fault === 'closeFail') throw Error('Close failed.');
            await Promise.resolve();
            device.opened = false;
            log.closed = true;
        },
        async sendReport(id, report) {
            requireFrame(device.opened && id === 0 && report.length === 64 && report[0] <= 63);
            log.reports++;
            pending.push(...report.slice(1,1+report[0]));
            if (log.reports === 1) {
                requireFrame(same(pending,0,0,0,0,255,255));
                pending = [];
                return;
            }
            const n = pending[2] + 256*pending[3];
            if (pending.length < n+6) return;
            const packet = Uint8Array.from(pending);
            pending = [];
            const p = packet.slice(4,-2);
            requireFrame(packet.length === n+6 && same(packet,...frame(p)));
            if (same(p,0,0)) {
                const answer = new Uint8Array(56);
                const put = (at,s)=>answer.set(new TextEncoder().encode(s),at);
                answer[0] = 1;
                put(1,fault === 'model' ? 'Other' : 'AVE-100');
                for (const i of [33,40,47]) put(i,'B1.0.0');
                if (++queries === 2 && fault === 'changed') put(47,'B1.0.1');
                put(54,fault === 'mode' ? 'A' : 'B');
                reply(answer);
            } else if (p[0] === 2) {
                requireFrame(queries === 2 && !log.started && same(p,2,0,...u32(ADDRESS),...u32(image.length-HEADER)));
                log.started = true;
                reply([3,fault === 'start' ? 0 : 1]);
            } else if (p[0] === 4) {
                const offset = HEADER + BLOCK*log.blocks;
                requireFrame(log.started && !log.restart && offset+BLOCK <= image.length &&
                    same(p,4,...u32(ADDRESS+log.blocks),...image.subarray(offset,offset+BLOCK)));
                log.blocks++;
                if (fault === 'timeout') return;
                if (fault === 'sendTimeout') return new Promise(()=>{});
                if (fault === 'truncated') {
                    const report = reports(frame([5,1]))[0];
                    report[0]--;
                    emit(report);
                    return;
                }
                if (fault === 'reportId') {
                    emit(reports(frame([5,1]))[0], 1);
                    return;
                }
                if (fault === 'disconnect') {
                    bus.dispatchEvent(Object.assign(new Event('disconnect'),{device}));
                    return;
                }
                if (fault === 'crc' || fault === 'malformed') {
                    const report = reports(frame([5,1]))[0];
                    if (fault === 'crc') report[8] ^= 1;
                    else report[0] = 64;
                    emit(report);
                    return;
                }
                reply(fault === 'ack' ? [5,2] : [5,1]);
                if (fault === 'duplicate' || (fault === 'surplus' && offset+BLOCK === image.length)) reply([5,1]);
            } else {
                requireFrame(same(p,255,0) && log.started && !log.restart && HEADER+BLOCK*log.blocks === image.length);
                log.restart = true;
            }
        }
    });
    bus.requestDevice = async ()=>fault === 'cancel' ? [] : fault === 'multiple' ? [device, device] : [device];
    return bus;
}

let busy = false, cleanupLocked = false;
async function rehearse(target, bytes, {fault, progress, signal, onStart} = {}) {
    const log = {reports:0, started:false, blocks:0, restart:false, closed:false};
    if (cleanupLocked) return {...failed('Cleanup unresolved. Reload the simulator.',{locked:true}),log};
    if (busy) return {...failed('Another rehearsal is active.'),log};
    busy = true;
    let wire, result;
    try {
        if (!Object.hasOwn(IMAGES,target) || !(bytes instanceof Uint8Array) ||
            bytes.length !== HEADER+BLOCK*IMAGES[target].blocks) return {...failed(NOT_OURS),log};
        if (signal?.aborted) return {...failed('Stopped before anything was sent.',{stopped:true}),log};
        const image = await checked(bytes,[IMAGES[target].hash]);
        if (!image) return {...failed(NOT_OURS),log};
        if (signal?.aborted) return {...failed('Stopped before anything was sent.',{stopped:true}),log};
        const hid = await openHid(virtualHid(image,fault,log),HID);
        if (!hid) return {...failed('No device was selected.'),log};
        wire = new Loader(hid);
        const error = signal?.aborted ? null : await greet(wire);
        if (signal?.aborted) result = failed('Stopped before start.',{stopped:true});
        else if (error) result = failed(error);
        else if (fault === 'range') {
            wire.blocks = IMAGES[target].blocks;
            await wire.send(Uint8Array.of(4,...u32(ADDRESS+wire.blocks),...new Uint8Array(BLOCK)));
            throw new Error('Range check failed.');
        } else result = await install(wire,image,target,{progress,signal,onStart});
    } catch (e) {
        result = failed(e.message,{written:log.started});
    } finally {
        if (wire && !await wire.close()) cleanupLocked = true;
        busy = false;
    }
    if (cleanupLocked) {
        const reason = result.is === 'done' ? 'Virtual transfer completed.' : result.why;
        result = failed(reason+' Close unconfirmed. Reload the simulator.',{
            locked:true, written:log.started, confirmed:result.confirmed ?? log.blocks
        });
    }
    return {...result,log};
}
globalThis.AveRehearsal = Object.freeze({images:IMAGES,rehearse});

// Only the physical page needs the verified transfer factory.
if (globalThis.document?.getElementById('gate')) globalThis.prepareAveTransfer = async (target, bytes) => {
    const win = globalThis.window ?? globalThis;
    if (!win.isSecureContext || win.top !== win) throw Error('Insecure or framed context.');
    if (cleanupLocked) throw Error('Cleanup unresolved. Reload the page.');
    if (!Object.hasOwn(IMAGES,target) || !(bytes instanceof Uint8Array) ||
        bytes.length !== HEADER + BLOCK * IMAGES[target].blocks) throw Error(NOT_OURS);
    const image = await checked(bytes,[IMAGES[target].hash]);
    if (!image) throw Error(NOT_OURS);
    return async (hid, ui) => {
        if (cleanupLocked) throw Error('Cleanup unresolved. Reload the page.');
        if (busy) throw Error('Another transfer session is active.');
        busy = true;
        let d, wire, started = false, restarting = false, confirmed = 0, closed = true, forgotten = false;
        let result, leftNow = false, disconnected;
        const left = new Promise(resolve=>{ disconnected = ()=>{ leftNow = true; resolve(true); }; });
        try {
            let selected;
            try {
                selected = await hid.requestDevice({filters:[{vendorId:HID.vendorId,productId:HID.productId}]});
            } catch (e) {
                return {is:'failed',preOpen:true,why:`The browser refused USB: ${e.message}`};
            }
            if (!selected.length) return {is:'failed',preOpen:true,why:'No device selected. No permission change requested.'};
            const matches = selected.filter(x=>matchesUnit(x,HID));
            if (matches.length !== 1) {
                let cleaned = true;
                for (const item of selected) {
                    if (!item.opened && typeof item.forget==='function') {
                        try { if (await within(item.forget().then(()=>true),1500) !== true) cleaned = false; }
                        catch { cleaned = false; }
                    } else cleaned = false;
                }
                const wrongChannel = selected.length === 1 &&
                    selected[0].vendorId === HID.vendorId && selected[0].productId === HID.productId;
                return {
                    is:'failed', preOpen:true,
                    why:(wrongChannel ? HID.words.other : 'Choose exactly one compatible 64-byte bootloader.') +
                        (cleaned ? ' Permission removed.' : ' Check browser HID permissions.')
                };
            }
            const candidate = matches[0];
            if (candidate.opened) return {is:'failed',preOpen:true,why:HID.words.taken+' No permission change requested.'};
            // Cleanup owns a handle only after our open succeeds, including a late open.
            const opening = candidate.open().then(()=>{ d = candidate; return true; });
            if (!await within(opening,HID.sendMs)) {
                ui.status('Open timed out. Waiting for cleanup. Do not retry.');
                await opening;
                throw Error('Late open. No reports sent.');
            }
            if (!d.opened) throw Error('Open unconfirmed.');
            wire = new Loader(hidWire(d,hid,HID.sendMs,disconnected));
            const error = await greet(wire);
            if (error) throw Error(error);
            const decision = await ui.confirm(left);
            if (decision !== true) throw Error(typeof decision==='string' ? decision : 'Cancelled before Start.');
            // install rechecks the private image and identity after confirmation.
            result = await install(wire,image,target,{
                onStart() {
                    if (!d.opened || !ui.active()) throw Error('Session no longer active.');
                    wire.quiet();
                    ui.status('Start requested. Keep power and USB connected.');
                    started = true;
                },
                onRestart() {
                    restarting = true;
                },
                progress(n,total) {
                    confirmed = n;
                    ui.status(n+' / '+total+' blocks confirmed. Keep power and USB connected.');
                }
            });
            confirmed = result.confirmed ?? confirmed;
            if (result.is==='done') {
                ui.status('Restart sent. Waiting for bootloader disconnect…');
                if (!await within(left,15000)) throw Error('Restart sent but bootloader disconnect unconfirmed.');
            } else if (restarting && confirmed===IMAGES[target].blocks) {
                ui.status('Disconnect during Restart. Confirming bootloader exit…');
                const sawDisconnect = leftNow || await within(left,15000) === true;
                result = failed(
                    sawDisconnect
                        ? 'USB disconnected while sending Restart (device reset or unplug).'
                        : result.why+' Restart disconnect unconfirmed.',
                    {written:true, confirmed, restartAmbiguous:sawDisconnect}
                );
            }
        } catch (e) {
            result = failed(e.message,{written:started,confirmed});
        } finally {
            try {
                if (wire) closed = await wire.close();
                else if (d?.opened) {
                    try { closed = await within(d.close().then(()=>true),HID.sendMs) === true; }
                    catch { closed = false; }
                }
                closed = closed && !d?.opened;
                if (!closed) cleanupLocked = true;
                if (d && closed && typeof d.forget==='function') {
                    try { forgotten = await within(d.forget().then(()=>true),1500) === true; }
                    catch { /* Report separately from transfer status. */ }
                }
            } finally {
                busy = false;
            }
        }
        if (!closed) {
            result = failed((result.is==='done' ? 'Restart sent.' : result.why)+' Close unresolved.',{
                locked:true, written:started, confirmed
            });
        }
        return {...result,started,confirmed,closed,forgotten};
    };
};
})();
