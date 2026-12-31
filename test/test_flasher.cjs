const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.join(__dirname,'..')
const read = file => fs.readFileSync(path.join(root,file))
const js = read('flasher/flasher.js').toString()
assert.doesNotMatch(js.replace(/\/\/[^\n]*/g,''),/navigator|fetch\(|WebSocket|XMLHttpRequest/)
require('../flasher/flasher.js')
const {rehearse} = globalThis.AveRehearsal
const stock = read('lab/data/stock.mr')
const enhanced = read('out/AveMaria-v1.0/Firmware/AVE_100.mr')
async function reject(target,bytes,options={}) {
    const r = await rehearse(target,bytes,options)
    assert.equal(r.is,'failed',JSON.stringify(r))
    assert.equal(r.log.restart,false)
    if (r.log.reports) assert(r.log.closed)
    return r
}
async function run() {
    for (const [target,image,count] of [['stock',stock,911],['enhanced',enhanced,921]]) {
        const input = Uint8Array.from(image)
        let seen = 0, lastTotal
        const promise = rehearse(target,input,{progress(n,total) {
            lastTotal = total
            seen = n === seen+1 ? n : NaN
        }})
        input.fill(0)
        assert.match((await reject(target,image)).why,/active/)
        const r = await promise
        assert.equal(r.is,'done',JSON.stringify(r))
        assert.equal(r.confirmed,count)
        assert.equal(seen,count)
        assert.equal(lastTotal,count)
        assert.deepEqual(r.log,{reports:5+9*count,started:true,blocks:count,restart:true,closed:true})
        console.log(target,count,'blocks checked, virtual restart OK')
        for (const i of [0,145,640,image.length-1]) {
            const bad = Buffer.from(image)
            bad[i] ^= 1
            assert.equal((await reject(target,bad)).log.reports,0)
        }
    }
    for (const [t,b] of [['stock',enhanced],['enhanced',stock],['other',stock],['__proto__',stock],['constructor',stock],['stock',stock.slice(1)],['enhanced',Buffer.alloc(640+927*512)]])
        assert.equal((await reject(t,b)).log.reports,0)
    for (const [fault,pattern] of [['cancel',/No device/],['multiple',/single/],['busyHid',/another program/],['asymmetric',/other channel/]]) {
        const r = await reject('stock',stock,{fault})
        assert.equal(r.log.reports,0,fault)
        assert.match(r.why,pattern,fault)
    }
    for (const fault of ['channel','model','mode','changed','start','crc','ack','malformed','reportId','duplicate','disconnect','surplus']) {
        const r = await reject('stock',stock,{fault})
        const started = !['channel','model','mode','changed'].includes(fault)
        assert.equal(r.written,started,fault)
        assert.equal(r.log.blocks,!started || fault==='start' ? 0 : fault==='surplus' ? 911 : 1,fault)
    }
    for (const stop of [0,3,911,'display']) {
        const ac = new AbortController()
        const r = await rehearse('stock',stock,{signal:ac.signal,
            onStart(){if (!stop) ac.abort()},
            progress(n){
                if (stop==='display') throw new Error('Display unavailable')
                if (n===stop) ac.abort()
            }})
        assert.equal(r.is,stop?'done':'failed')
        assert.equal(r.log.started,!!stop)
        assert.equal(r.log.blocks,stop?911:0)
        assert.equal(r.log.restart,!!stop)
        if (!stop) assert.equal(r.stopped,true)
        if (stop!=='display') assert(ac.signal.aborted)
    }
    const timer = global.setTimeout
    try {
        global.setTimeout = (fn,ms)=>timer(fn,Math.min(ms,10))
        for (const fault of ['timeout','sendTimeout','truncated','range']) {
            const r = await reject('stock',stock,{fault})
            assert.equal(r.log.blocks,fault==='range' ? 0 : 1)
            assert.equal(r.confirmed,0)
            assert.match(r.why,/stopped|broke off|outside/)
        }
        for (const fault of ['closeHang','closeFail']) {
            // Each simulated page has its own persistent cleanup lock.
            delete require.cache[require.resolve('../flasher/flasher.js')]
            require('../flasher/flasher.js')
            const page = globalThis.AveRehearsal
            const r = await page.rehearse('stock',stock,{fault})
            assert.equal(r.is,'failed')
            assert.equal(r.locked,true)
            assert.equal(r.confirmed,911)
            assert.equal(r.log.closed,false)
            assert.match(r.why,/Close unconfirmed/)
            const retry = await page.rehearse('enhanced',enhanced)
            assert.equal(retry.locked,true)
            assert.equal(retry.log.reports,0)
        }
        delete require.cache[require.resolve('../flasher/flasher.js')]
        require('../flasher/flasher.js')
    } finally { global.setTimeout = timer }
    // Exercise the page handlers with local Files and a minimal offline DOM.
    const ids = [...read('flasher/simulation.html').toString().matchAll(/ id="(\w+)"/g)]
    const ui = Object.fromEntries(ids.map(([,id])=>[id,{}]))
    ui.file.files = []
    global.document = {getElementById:id=>ui[id]}
    require('../flasher/ui.js')
    assert(ui.stock.disabled && ui.enhanced.disabled)
    const badStock = Buffer.from(stock)
    badStock[640] ^= 1
    ui.file.files = [new File([badStock],'AVE_100.mr')]
    ui.file.onchange()
    await ui.stock.onclick()
    assert.match(ui.status.textContent,/^Simulation failed\./)
    ui.file.files = [new File([stock],'AVE_100.mr')]
    ui.file.onchange()
    await ui.enhanced.onclick()
    assert.match(ui.status.textContent,/size does not match/)
    const pending = ui.stock.onclick()
    assert(ui.file.disabled && ui.enhanced.disabled && !ui.stop.disabled)
    ui.stop.onclick()
    await pending
    assert.match(ui.status.textContent,/^Simulation stopped\./)
    const original = Object.getOwnPropertyDescriptor(navigator,'locks')
    let available = false
    Object.defineProperty(navigator,'locks',{configurable:true,value:{
        request(name,opts,fn){return fn(available ? {name} : null)}
    }})
    await ui.stock.onclick()
    assert.match(ui.status.textContent,/Another tab/)
    available = true
    let disabledDuringTransfer
    Object.defineProperty(ui.bar,'value',{set(n){if(n===1) disabledDuringTransfer=ui.stop.disabled}})
    await ui.stock.onclick()
    assert.equal(disabledDuringTransfer,true)
    if (original) Object.defineProperty(navigator,'locks',original)
    else delete navigator.locks
    assert.match(ui.status.textContent,/911 blocks confirmed/)
    assert(!ui.file.disabled && ui.stop.disabled)
    delete global.document
    console.log('Allowlist, isolation, identity, ACK, CRC, disconnect, surplus, cancellation, timeout and bounds OK')
}
run().catch(e=>{console.error(e);process.exitCode=1})
