// Standalone offline audit. Node only, no USB or firmware files.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const read = file => fs.readFileSync(path.join(__dirname,'../flasher',file),'utf8')
const source = read('diagnostic.js')
assert.deepEqual([...read('diagnostic.html').matchAll(/<script src="([^"]+)"/g)].map(m=>m[1]),['diagnostic.js'])
assert.equal(source.match(/\.sendReport\(/g).length,2)
assert.doesNotMatch(source,/sendFeatureReport|receiveFeatureReport|fetch\(|WebSocket|AveRehearsal|flasher\.js/)
const expected = ['0600000000ffff','08aa55020000001297'].map(hex=>hex.padEnd(128,'0'))
const reply = '3eaa553800014156452d3130300000000000000000000000000000000000000000000000000042312e302e300042312e302e300042312e302e30004200cc7600'
function crc16(bytes) {
    let crc = 0
    for (const byte of bytes) {
        crc ^= byte << 8
        for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 32768 ? 4129 : 0)) & 65535
    }
    return crc ^ 65535
}
function fixture(fault) {
    const button = {disabled:true}, result = {}, hid = new EventTarget()
    const inRep = [{reportId:fault==='repId'?1:0,items:fault==='emptyItems'?[]:[{reportSize:8,reportCount:fault==='channel'?1024:64}]}]
    const outRep = [{reportId:0,items:[{reportSize:8,reportCount:fault==='channel'||fault==='asymmetric'?1024:64}]}]
    let opens=0, closes=0, forgets=0, selections=0
    const sent=[]
    const d = Object.assign(new EventTarget(),{
        vendorId:0x34db,productId:fault==='pid'?1:0xf000,opened:fault==='busy',
        collections:fault==='twoCollections'?[{inputReports:inRep,outputReports:outRep},{inputReports:inRep,outputReports:outRep}]:[{inputReports:inRep,outputReports:outRep}],
        async open(){
            if (fault==='openFail') throw Error('Open denied')
            if (fault==='openHang') return new Promise(()=>{})
            if (fault==='lateOpen' || fault==='lateReject') {
                await new Promise(resolve=>setTimeout(resolve,30))
                if (fault==='lateReject') throw Error('Late denial')
            }
            opens++; this.opened=true
        },
        async close(){
            if (fault==='wedged') return new Promise(()=>{})
            closes++; this.opened=false
            if (fault==='closeFail') throw Error('Close fault')
        },
        async forget(){
            if (fault==='wedged' || fault==='forgetHang') return new Promise(()=>{})
            if (fault==='forgetFail') throw Error('Denied')
            forgets++
        },
        async sendReport(id,bytes) {
            sent.push([id,Buffer.from(bytes).toString('hex')])
            if (fault==='send') throw Error('Failed to send')
            if (fault==='hang' || fault==='wedged') return new Promise(()=>{})
            if (fault==='disconnect') {
                hid.dispatchEvent(Object.assign(new Event('disconnect'),{device:d}))
                return
            }
            if (bytes[0]===6 && fault!=='early' && fault!=='doubleFault') return
            if (fault==='timeout') return
            const r = Buffer.from(reply,'hex')
            if (fault==='crc') r[12]^=1
            if (fault==='length') r[0]--
            if (fault==='version' || fault==='controlChars') {
                if (fault==='version') r[57]=49
                else Buffer.from('Bad\nKnown.\x1b\0').copy(r,6)
                r.writeUInt16BE(crc16(r.subarray(3,61)),61)
            }
            const backing = Buffer.alloc(96,0xff)
            r.copy(backing,17)
            const data = new DataView(backing.buffer,backing.byteOffset+17,64)
            const emit=()=>d.dispatchEvent(Object.assign(new Event('inputreport'),{data,reportId:fault==='id'?1:0}))
            if (fault==='asyncReply') { setTimeout(emit,2); return }
            if (fault==='lateReply') { setTimeout(emit,30); return }
            emit()
            if (fault==='duplicate') emit()
            if (fault==='doubleFault') hid.dispatchEvent(Object.assign(new Event('disconnect'),{device:d}))
        }
    })
    if (fault==='unsupported') delete d.forget
    hid.requestDevice=async options=>{
        selections++
        assert.equal(JSON.stringify(options.filters),'[{"vendorId":13531,"productId":61440}]')
        return fault==='cancel'?[]:fault==='multiple'?[d,d]:[d]
    }
    const window={isSecureContext:true}
    window.top=window
    let lockHeld = false
    const locks = fault==='noLocks' ? undefined : {async request(name,opts,fn) {
        assert.equal(name,'ave100-transfer')
        assert.equal(opts.mode,'exclusive')
        assert(opts.ifAvailable)
        if (fault==='otherTab' || lockHeld) return fn(null)
        lockHeld = true
        try {
            const out = await fn({name})
            assert.equal(button.disabled,true)
            await new Promise(resolve=>setTimeout(resolve,5))
            return out
        } finally { lockHeld = false }
    }}
    vm.runInNewContext(source,{window,navigator:{hid,locks},document:{getElementById:id=>id==='identify'?button:result},
        setTimeout:fn=>setTimeout(fn,10),clearTimeout})
    assert.equal(selections,0)
    return async (reason,count)=>{
        sent.length=0
        if (fault==='noLocks') {
            assert(button.disabled && !button.onclick,'No Web Locks must disable identification')
            assert.match(result.textContent,reason)
            assert.equal(selections,0)
            return
        }
        const n=selections, prevForgets=forgets
        const running=button.onclick()
        await button.onclick()
        const late = fault==='lateOpen' || fault==='lateReject'
        const locked = late || ['wedged','openHang','closeFail'].includes(fault)
        if (locked) {
            for(let i=0;i<100 && !reason.test(result.textContent);i++) await new Promise(r=>setTimeout(r,1))
            assert(lockHeld,fault)
        } else await running
        if (fault==='otherTab') {
            assert.equal(selections,0)
            assert.match(result.textContent,reason)
            assert(!button.disabled)
            return
        }
        assert.equal(selections,n+1)
        assert.deepEqual(sent,expected.slice(0,count).map(hex=>[0,hex]),fault)
        assert.match(result.textContent,reason)
        if (fault!=='wedged') {
            assert.equal(opens,closes,fault)
            if (opens>0 && count===2 && !fault) assert.equal(forgets,prevForgets+1)
        }
        assert.equal(button.disabled,locked,fault)
        if (locked) {
            await button.onclick()
            assert.equal(selections,n+1)
        }
        if (late) {
            await new Promise(resolve=>setTimeout(resolve,50))
            assert.equal(closes,fault==='lateOpen'?1:0)
            assert.equal(d.opened,false)
            assert.equal(forgets,1)
            assert.equal(sent.length,0)
            assert.equal(button.disabled,false)
            assert.match(result.textContent,/Browser confirmed permission removal/)
        }
    }
}
for (const env of [{window:{isSecureContext:false,top:null},nav:{hid:{}}},{window:{isSecureContext:true,top:{}},nav:{hid:{}}},{window:{isSecureContext:true,top:null},nav:{}}]) {
    if (!env.window.top) env.window.top = env.window
    const button = {disabled:true}, result = {}
    vm.runInNewContext(source,{window:env.window,navigator:env.nav,document:{getElementById:id=>id==='identify'?button:result},setTimeout,clearTimeout})
    assert.equal(button.disabled,true)
    assert.match(result.textContent,/secure context/)
}
async function run(){
    await fixture('noLocks')(/Web Locks/,0)
    await fixture('otherTab')(/Another tab/,0)
    const check=fixture()
    await check(/Known bootloader identified/,2)
    await check(/Connection closed/,2)
    await fixture('asyncReply')(/Known bootloader identified[\s\S]*Connection closed/,2)
    for (const [fault,reason,count] of [
        ['cancel',/cancelled/,0],['multiple',/exactly one/,0],['channel',/64-byte/,0],
        ['asymmetric',/64-byte/,0],['twoCollections',/64-byte/,0],['repId',/64-byte/,0],['emptyItems',/64-byte/,0],
        ['pid',/compatible/,0],['busy',/already open/,0],['openFail',/Open denied/,0],['openHang',/USB timeout/,0],
        ['lateOpen',/Open pending/,0],['lateReject',/Open pending/,0],
        ['forgetFail',/Permission removal unconfirmed/,2],['forgetHang',/Permission removal unconfirmed/,2],
        ['unsupported',/Permission removal unconfirmed/,2],
        ['disconnect',/disconnected/,1],['send',/Failed to send/,1],['hang',/timeout/,1],
        ['wedged',/USB timeout\.\nClose failed\./,1],['closeFail',/Known bootloader[\s\S]*Close failed\./,2],
        ['timeout',/timeout/,2],['lateReply',/USB timeout/,2],['crc',/CRC failed/,2],['length',/Unexpected/,2],
        ['version',/Unrecognized/,2],['controlChars',/Unrecognized[\s\S]*Model: Bad\?Known\.\?/,2],
        ['early',/Unsolicited/,1],['doubleFault',/Unsolicited/,1],['duplicate',/duplicate/,2],['id',/Unexpected/,2]
    ]) await fixture(fault)(reason,count)
    await new Promise(r=>setTimeout(r,40))
    console.log('Read-only WebHID: exact reports, identity, async/late replies, wedged close, faults, cleanup and reconnect OK')
}
run().catch(e=>{console.error(e);process.exitCode=1})
