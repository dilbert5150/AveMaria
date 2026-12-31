"""Link the verified AVE-100 V1.2.0 application and the local ELF. No USB or updater."""
from pathlib import Path
from hashlib import sha256
import struct
import subprocess
import sys
import tempfile

HERE=Path(__file__).resolve().parents[1]
COPY=HERE/'lab/data/stock.mr'
OUT=HERE/'out/AveMaria-v1.0/Firmware/AVE_100.mr'
STOCK_SHA='bb66c171519dc0026136fc1630ef0ce9bf934d41085769de4e67d899dad03687'
APP_SHA='468da8c1e7849c7fd1fe72e7e69d67f711e7b61cac737ba44b2a7f465193557c'
MR_SHA='fe132251600acc3b10b305554bccbce0189a2b80f6aacb1ed07de99e330880f8'
BASE=0x60010000
CODE=0x24000
STATE=0x30000
APP=HERE/'out'/'AveMaria-v1.0-app.bin'
ELF=HERE/'out'/'avemaria.elf'
CALLS={
    0x16336:(0x174c0,'audio_sample'),
    0x9754:(0x16808,'detector_tick'),
    0x16498:(0x2b88,'correct'),
    0xdbb6:(0x720,'blend'),
    0x1bb6c:(0x15760,'scan_panel'),
    0x1e9d2:(0x15fa0,'panel_led'),
    0x1eb84:(0x15fa0,'panel_led'),
}

def check(data):
    if sha256(data).hexdigest()!=STOCK_SHA:
        raise ValueError('Expected the original AVE-100 V1.2.0 MR (SHA-256 mismatch)')
    return data

def branch_target(code,pc):
    a,h=struct.unpack_from('<HH',code,pc)
    assert a&0xf800==0xf000 and h&0xd000==0xd000
    s=(a>>10)&1
    i1=1^s^((h>>13)&1)
    i2=1^s^((h>>11)&1)
    return pc+4-(s<<24)+(i1<<23)+(i2<<22)+((a&1023)<<12)+((h&2047)<<1)

def module(elf=ELF):
    b=elf.read_bytes()
    assert b[:6]==b'\x7fELF\x01\x01' and struct.unpack_from('<HH',b,16)==(2,40)
    off=struct.unpack_from('<I',b,32)[0]
    sections=[struct.unpack_from('<10I',b,off+40*i) for i in range(struct.unpack_from('<H',b,48)[0])]
    symbols={}
    text=None
    size=0
    for _,kind,flags,addr,pos,n,link,_,_,stride in sections:
        if flags&2:
            if kind==1 and addr==CODE and flags==6:
                text=b[pos:pos+n]
            elif kind==8 and addr==STATE and flags==3:
                size=n
            else:raise ValueError('unexpected allocated section')
        if kind==2:
            for i in range(pos,pos+n,stride):
                key,value,length,info,_,index=struct.unpack_from('<IIIBBH',b,i)
                name=b[sections[link][4]+key:].split(b'\0',1)[0].decode()
                if name and info>>4==1:
                    # The linker discarded .ARM.exidx, including its unwind references.
                    if not index and name in ('__aeabi_unwind_cpp_pr0','__aeabi_unwind_cpp_pr1'):continue
                    assert index,name
                    symbols[name]=value
    assert symbols['session']==STATE and 0<size<=0x8000 and size%16==0
    assert text and CODE+len(text)<=STATE and len(text)%16==0
    return text,size,symbols

def assemble(elf=ELF):
    if not __debug__:raise RuntimeError('checks required')
    stock=check(COPY.read_bytes())
    app=bytearray(stock[0x280:])
    text,size,symbols=module(elf)
    # Keep every factory load address unchanged. Point the scatter loader at a
    # copy of all five original records followed by the two new ITCM records.
    ptr=0x6b4-0x280
    start,end=struct.unpack_from('<II',app,ptr)
    table=app[ptr+start:ptr+end]
    src,dst,n,copy=struct.unpack_from('<IIII',table)
    zero=struct.unpack_from('<I',table,76)[0]
    assert len(table)==80 and dst+n<=CODE and (copy,zero)==(BASE+0x498,BASE+0x4b4)
    pos=src-BASE-dst
    orig=bytes(dst)+stock[0x8f0:0x8f0+n]
    for pc,(old,name) in CALLS.items():
        target=symbols[name]
        assert branch_target(orig,pc)==old and CODE<=target<CODE+len(text) and target&1
        delta=target-1-pc-4
        assert 0<delta<0x400000 and not delta%2
        struct.pack_into('<HH',app,pos+pc,0xf000|(delta>>12),0xf800|((delta>>1)&2047))
    linked=bytes(dst)+app[pos+dst:pos+dst+n]
    assert all(branch_target(linked,p)==symbols[name]-1 for p,(_,name) in CALLS.items())
    table+=struct.pack('<8I',BASE+len(app),CODE,len(text),copy,0,STATE,size,zero)
    app+=text
    struct.pack_into('<II',app,ptr,len(app)-ptr,len(app)+len(table)-ptr)
    app+=table
    app+=b'\xff'*(-len(app)%512)
    assert len(app)<0x80000 and app[:ptr]==stock[640:640+ptr]
    return bytes(app)

def build():
    if not __debug__:raise SystemExit('Disable Python optimization')
    if not COPY.is_file():raise SystemExit('Place the original AVE-100 V1.2.0 MR at lab/data/stock.mr')
    stock=check(COPY.read_bytes())
    zig=[sys.executable,'-m','ziglang']
    if subprocess.check_output(zig+['version'],text=True).strip()!='0.14.1':
        raise SystemExit('Expected ziglang==0.14.1')
    flags=['-target','thumb-freestanding-eabihf','-mcpu=cortex_m7+fp_armv8d16',
           '-mfloat-abi=hard','-O3','-ffreestanding','-fno-stack-protector',
           '-ffp-contract=off','-Wall','-Werror']
    with tempfile.TemporaryDirectory() as tmp:
        dsp,device,elf=[Path(tmp)/name for name in ('dsp.o','device.o','app.elf')]
        subprocess.run(zig+['cc',*flags,'-c','src/avemaria.c','-o',dsp],cwd=HERE,check=True)
        subprocess.run(zig+['cc',*flags,'-DAVE_STANDALONE','-c','src/ave_c.c','-o',device],cwd=HERE,check=True)
        subprocess.run(zig+['ld.lld','-T','src/ave_standalone.ld',dsp,device,'-o',elf],cwd=HERE,check=True)
        app=assemble(elf)
    header=bytearray(stock[:640])
    struct.pack_into('<II',header,141,len(app)+640,len(app))
    package=header+app
    if sha256(app).hexdigest()!=APP_SHA or sha256(package).hexdigest()!=MR_SHA:
        raise SystemExit('Build differs from AveMaria v1.0. No package written.')
    OUT.parent.mkdir(parents=True,exist_ok=True)
    if not OUT.exists():
        with OUT.open('xb') as f:f.write(package)
    if OUT.read_bytes()!=package:
        raise SystemExit(f'Existing file differs, refusing to overwrite {OUT}')
    print(OUT,MR_SHA)

if __name__=='__main__' and sys.argv[1:]==['--firmware']:
    build()
elif __name__=='__main__' and len(sys.argv)==1:
    result=assemble()
    print(len(result),sha256(result).hexdigest())
    APP.write_bytes(result)
elif __name__=='__main__':
    raise SystemExit('Usage: python lab/build_app.py --firmware')
