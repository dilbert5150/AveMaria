// Isolated browser mock only. No host navigator or real HID devices.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const read = f=>fs.readFileSync(__dirname+'/../'+f)
const source = read('flasher/flasher.js').toString()
const page = read('flasher/physical.html').toString()
const ui = read('flasher/physical.js').toString()
const stock = read('lab/data/stock.mr')
const enhanced = read('out/AveMaria-v1.0/Firmware/AVE_100.mr')
const tick = ()=>new Promise(resolve=>setTimeout(resolve,1))
async function until(test) {
    for(let i=0;i<500;i++) { if(test()) return; await tick() }
    assert.fail('Timed out waiting for expected page state')
}
async function run(fault='',target='stock') {
    const image = target==='stock'?stock:enhanced
    const nodes = Object.fromEntries([...page.matchAll(/id="(\w+)"/g)].map(m=>[m[1],{}]))
    const log = {reports:0,blocks:0,started:false,restart:false}
    const window = Object.assign(new EventTarget(),{isSecureContext:true})
    window.top = window
    let locked=false, picks=0
    const navigator = {locks:{async request(name,opts,fn) {
        assert.equal(name,'ave100-transfer')
        assert.equal(opts.mode,'exclusive')
        assert(opts.ifAvailable)
        locked=true
        try { return await fn(fault==='busy'?null:{name}) }
        finally { locked=false }
    }}}
    const doc = {visibilityState:'visible',getElementById:id=>nodes[id]}
    const context = vm.createContext({window,navigator,document:doc,
        EventTarget,Event,TextEncoder,Uint8Array,DataView,performance,crypto,clearTimeout,
        setTimeout:(fn,ms)=>setTimeout(fn,ms===60000 && fault!=='expired'?ms:Math.min(ms,25))})
    if(fault==='simulation') {
        delete nodes.gate
        vm.runInContext(source,context)
        assert.equal(context.prepareAveTransfer,undefined)
        return
    }
    // Expose only the virtual fixture inside this isolated VM.
    vm.runInContext(source.replace('function virtualHid(', 'globalThis.fixture=virtualHid; function virtualHid('),context)
    const bus = navigator.hid = context.fixture(image,fault==='cancel'?'':fault,log)
    const [device] = await bus.requestDevice()
    const pick = bus.requestDevice
    bus.requestDevice = async opts=>{
        assert(locked)
        picks++
        return fault==='cancel'?[]:pick(opts)
    }
    const send = device.sendReport.bind(device)
    device.sendReport = async (...args)=>{
        assert(locked)
        await send(...args)
        if(fault==='hiddenStart' && log.reports===3) doc.visibilityState='hidden'
        if(log.restart) {
            if(fault==='instantReset') {
                bus.dispatchEvent(Object.assign(new Event('disconnect'),{device}))
                throw Error('Failed to write report.')
            }
            if(fault==='restartNoDisconnect') throw Error('Failed to write report.')
            if(fault!=='missing') bus.dispatchEvent(Object.assign(new Event('disconnect'),{device}))
        }
    }
    if(fault==='late') device.open = async()=>{await new Promise(r=>setTimeout(r,60)); device.opened=true}
    device.forget = async()=>{assert(!device.opened);log.forgotten=true}
    if(fault==='noLocks') delete navigator.locks
    if(fault==='statusError') {
        let value='', threw=false
        Object.defineProperty(nodes.message,'textContent',{
            get(){ return value },
            set(v){
                if(!threw && /^1 \/ 911 blocks confirmed/.test(v)) { threw=true; throw Error('UI glitch') }
                value = v
            }
        })
    }
    vm.runInContext(ui,context)
    assert.equal(context.prepareAveTransfer,undefined)
    if(fault==='noLocks') return assert.equal(nodes.choose.onclick,undefined)
    nodes.target.value = target
    const bytes = Buffer.from(image)
    if(fault==='bad') bytes[640]^=1
    nodes.package.files=[new File([bytes],'AVE_100.mr')]
    await nodes.package.onchange()
    if(fault==='bad') {
        await nodes.choose.onclick()
        assert(nodes.choose.disabled && !picks)
        return
    }
    assert.equal(nodes.choose.disabled,false)
    const pending = nodes.choose.onclick()
    await nodes.choose.onclick()
    if(['busy','cancel','channel','late','multiple','busyHid','expired'].includes(fault)) {
        await pending
        assert.equal(log.started,false)
        assert.equal(picks,fault==='busy'?0:1)
        assert(!nodes.choose.disabled && !nodes.setup.disabled,fault)
        if(fault==='busyHid') {
            assert(device.opened,'An existing connection must remain open')
            assert(!log.closed && !log.forgotten && !log.reports)
            device.opened=false // Original owner releases the handle.
            const retry=nodes.choose.onclick()
            await until(()=>nodes.cancel.onclick)
            nodes.cancel.onclick()
            await retry
            assert(picks===2 && log.closed && log.forgotten && !log.started)
        }
        if(fault==='channel') {
            assert(log.forgotten)
            assert.match(nodes.message.textContent,/other "Bootloader" entry[\s\S]*Permission removed/)
        }
        if(fault==='expired') assert.match(nodes.message.textContent,/Confirmation expired before Start\./)
        if(fault==='late') assert(log.closed && !log.reports)
        return
    }
    await until(()=>nodes.start.onclick)
    if(fault==='confirmDisconnect') {
        bus.dispatchEvent(Object.assign(new Event('disconnect'),{device}))
        await pending
        assert.equal(log.started,false)
        assert.match(nodes.message.textContent,/Device disconnected before Start\./)
        assert(!nodes.choose.disabled && log.closed && log.forgotten)
        return
    }
    assert(!nodes.entry && !nodes.sole && !nodes.start.disabled && !log.started)
    assert.equal(nodes.start.textContent,target==='stock'?'Restore Stock 1.2.0':'Flash AveMaria v1.0')
    if(fault==='abort') nodes.cancel.onclick()
    else nodes.start.onclick()
    if(fault==='closeFail') {
        await until(()=>/Close unresolved/.test(nodes.message.textContent))
        assert(locked && !log.forgotten)
        return
    }
    if(['abort','changed','hiddenStart','ack','disconnect','missing','restartNoDisconnect'].includes(fault)) {
        await pending
        assert.equal(log.started,!['abort','changed','hiddenStart'].includes(fault),fault)
        assert.equal(log.restart,['missing','restartNoDisconnect'].includes(fault),fault)
        assert.equal(nodes.pass.onclick,undefined)
        assert.equal(nodes.choose.disabled,log.started)
        assert(log.closed && log.forgotten)
        if(fault==='hiddenStart') assert.match(nodes.message.textContent,/Session no longer active\./)
        if(fault==='missing' || fault==='restartNoDisconnect') assert.match(nodes.message.textContent,/disconnect unconfirmed/)
        return
    }
    await until(()=>nodes.pass.onclick)
    assert(log.restart && log.closed && log.forgotten && locked)
    assert.equal(log.blocks,target==='stock'?911:921)
    assert.equal(picks,1)
    nodes.pass.onclick()
    assert(nodes.pass.disabled)
    if(fault==='failedCheck') nodes.fail.onclick()
    else {
        for(const c of [nodes.boot,nodes.audio,nodes.usb]) {c.checked=true;c.onchange()}
        assert(!nodes.pass.disabled)
        nodes.pass.onclick()
    }
    await pending
    assert(!locked)
    assert.equal(nodes.choose.disabled,fault==='failedCheck')
    assert.equal(nodes.setup.disabled,fault==='failedCheck')
    if(fault==='statusError') assert.match(nodes.message.textContent,/^911 blocks confirmed\./)
    if(fault==='instantReset') assert.match(nodes.message.textContent,/ambiguous Restart disconnect/)
    assert.match(nodes.message.textContent,fault==='failedCheck'?/verification failed/:/Operator confirmed/)
    if (!fault) {
        const next = {reports:0,blocks:0,started:false,restart:false}
        navigator.hid = context.fixture(image,'',next)
        const retry = nodes.choose.onclick()
        await until(()=>nodes.start.onclick)
        assert(!next.started && locked)
        nodes.cancel.onclick()
        await retry
        assert(next.closed && !next.started && !locked && !nodes.choose.disabled)
    }
}
;(async()=>{
    for(const fault of ['simulation','noLocks','busy','cancel','channel','multiple','busyHid','late','bad','expired','confirmDisconnect','abort','changed','hiddenStart','ack','disconnect','missing','restartNoDisconnect','instantReset','statusError','closeFail','failedCheck','']) await run(fault)
    await run('','enhanced')
    console.log('Mock physical workflow: isolation, locks, selection, confirmation, faults, cleanup, restart and repeat sessions OK')
})().catch(e=>{console.error(e);process.exitCode=1})
