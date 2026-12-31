// AVE-100 V1.2.0. SAI owns history and ramp position, GPT owns the controller.
// The scan task owns the mode. No allocation, waiting or OS calls in interrupts.
static unsigned manual_root(void) {
    unsigned key=U8(PANEL+3), accidental=U8(PANEL+5);
    if (key>=7 || accidental>2) return 12;
    unsigned natural=U16(0x20000018+2*key); // Stock 0x647e: B A G F E D C
    return (natural+13-accidental)%12;
}

void scan_panel(void) {
    unsigned key=U8(PANEL+3);
    ((void (*)(void))0x15761)();
    gesture(S.ms,key);
}

void audio_sample(float sample) {
    // At 44100 Hz the fractional accumulator advances 10 ms per 441 samples.
    unsigned f=S.fraction+10;
    if (f>=441) { f-=441; ++S.ms; }
    S.fraction=f;
    // Record a completed fade even if it falls between two GPT ticks.
    // Keep warm history at knob minimum, but never collect muted pad audio.
    unsigned collect=S.enhanced;
    if (collect && MIX==0) {
        unsigned pad=U8(PANEL+9), raw=RAW;
        if (!pad || raw<=40 || raw>4095) {
            if (!S.dry) ++S.generation;
            S.dry=1;
            if (!pad) {
                S.history=S.filled=S.write=0;
                collect=0;
            }
        } else S.dry=0;
    } else if (collect && S.dry) S.dry=0;
    unsigned sync=collect && !S.filled && !S.write;
    unsigned pending=sync ? U32(0x20002ea8) : 0;
    if (collect && S.history) {
        unsigned i=S.write;
        S.samples[i]=sample;
        if (i<960) S.samples[i+2880]=sample;
        S.write=(i==2879 ? 0 : i+1);
        unsigned count=S.filled+1;
        fence();
        S.filled=count==5760 ? 2880 : count;
    }
    ((void (*)(float))0x174c1)(sample);
    if (sync && !pending && U32(0x20002ea8)) S.history=1;
}

void detector_tick(void) {
    unsigned pending=U32(0x20002ea8);
    ((void (*)(void))0x16809)();
    if (!S.enhanced) return;
    unsigned generation=S.generation, raw=RAW;
    unsigned bypass=raw<=40 || raw>4095 || !U8(PANEL+9);
    // Stock may leave pending set indefinitely with the pad off.
    if (generation!=S.worker_generation || (bypass && MIX==0)) {
        S.ready=0;
        S.controller.valid=S.controller.waiting=S.controller.bad=0;
        S.controller.age=S.controller.shift=0;
        S.worker_generation=generation;
    }
    if (bypass || !pending || U32(0x20002ea8)) return;
    // Stock stores intermediate accidentals in the learned-root word.
    unsigned scale=U8(PANEL+4);
    unsigned root=scale==1 ? U32(0x20002d94) : manual_root();
    if (root>=12 || scale>2) {
        S.controller.valid=S.controller.waiting=S.controller.bad=0;
        S.controller.age=S.controller.shift=0;
        S.ready=0;
        return;
    }
    unsigned next=S.published+1;
    unsigned bank=next&1;
    // Last two completed groups of 960. The first group is mirrored at the end.
    // An audio interrupt may write the third group while the worker runs.
    unsigned completed=S.filled;
    if (completed<1920) return;
    fence();
    unsigned slot=(completed/960)%3;
    const float *history=S.samples+((slot+1)%3)*960;
    unsigned minor=scale==1 ? U32(0x20008c28) : scale==2;
    unsigned mask=U8(PANEL)==1 ? AVEMARIA_CHROMATIC : minor ? AVEMARIA_MINOR : AVEMARIA_MAJOR;
    int n=avemaria_update(&S.controller,history,F32(0x200030f8),mask,root,
                             100.0*raw/4095,960,S.ratios[bank]);
    if (n!=30 || S.generation!=generation || S.filled/960!=completed/960) {
        S.ready=0;
        return;
    }
    fence();
    S.published=next;
    S.ready=1;
}

void correct(float *input,float *out) {
    if (!S.enhanced) {
        ((void (*)(float*,float*))0x2b89)(input,out);
        return;
    }
    float ratio=1;
    if (S.ready && S.worker_generation==S.generation) {
        unsigned index=S.published;
        fence();
        if (index!=S.consumed) {
            S.consumed=index;
            S.position=0;
        }
        unsigned i=S.position;
        ratio=S.ratios[index&1][i/32];
        if (i<959) S.position=i+1;
    }
    // Use B2's initial period only for this shifter, never for Harmony.
    unsigned hz=U32(0x20008834);
    if (!hz) F32(0x20008834)=220;
    S.hermite=1;
    ((void (*)(float*,float*,float))0x1bd89)(input,out,ratio);
    S.hermite=0;
    if (!hz) U32(0x20008834)=0;
}
