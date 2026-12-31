// Shared panel and DSP code. Only AVE_STANDALONE uses the firmware scheduler.
#include "avemaria.h"
#define REG(type,addr) (*(volatile type *)(addr))
#define U8(a) REG(unsigned char,a)
#define U16(a) REG(unsigned short,a)
#define U32(a) REG(unsigned,a)
#define F32(a) REG(float,a)
#define PANEL 0x20001340
#define RAW U16(PANEL+24)
#define MIX F32(0x20000030)
#define LED_FLAGS U8(0x20014d3c)
typedef struct {
    volatile unsigned enhanced, armed, held, since, settings, blinking, changed;
    volatile unsigned position, ready, history, hermite;
    AveMaria controller;
#ifdef AVE_STANDALONE
    volatile unsigned generation, published, consumed, ms, fraction, filled, write;
    volatile unsigned worker_generation;
    float ratios[2][30], samples[3840];
    volatile unsigned dry;
#else
    float ratios[30], samples[1920];
#endif
} Session;
#ifdef AVE_STANDALONE
Session session;
#define S session
#define SESSION_LITERAL "session"
static inline void fence(void) { __asm__ volatile("dmb sy" ::: "memory"); }
#else
#define S (*(Session *)0x21000000)
#define SESSION_LITERAL "0x21000000"
#endif

// Called after debounce, before delivery of the KEY event to the old handler.
static void gesture(unsigned ms,unsigned key) {
    unsigned keys=U32(0x200028a0)&0x803f;
    unsigned scale=U8(PANEL+4);
    unsigned settings=key | scale<<8 | U8(PANEL+5)<<16 | U8(PANEL)<<24;
    if (S.blinking && (ms-S.changed>=180 || RAW>40)) {
        S.blinking=0;
        LED_FLAGS|=4;
    }
    // At boot the debounced mask is still zero for a held physical KEY.
    unsigned physical=U32(0x2000288c)&0x803f;
    if (!keys && !physical) {
        S.armed=1;
        S.held=0;
        return;
    }
    unsigned expected=key==6 ? 0x8000 : key<6 ? 1u<<(5-key) : 0;
    if (!keys) return;
    if (!S.armed || physical!=keys || keys!=expected || (scale!=0 && scale!=2) ||
        RAW>40 || MIX!=0 || (S.held && S.settings!=settings)) {
        S.armed=S.held=0;
        return;
    }
    if (!S.held) {
        S.since=ms;
        S.settings=settings;
        S.held=1;
    } else if (ms-S.since>=2000) {
        S.armed=S.held=0;
        S.changed=ms;
        S.blinking=1;
#ifdef AVE_STANDALONE
        unsigned enable=!S.enhanced;
        // Quiesce both interrupts before touching their state.
        S.enhanced=0;
        fence();
        S.generation++;
        S.dry=S.history=S.filled=S.write=S.ready=0;
        fence();
        S.enhanced=enable;
#else
        S.ready=S.hermite=0;
        S.controller.valid=S.controller.waiting=S.controller.bad=0;
        S.controller.age=S.controller.shift=0;
        S.enhanced^=1;
#endif
        LED_FLAGS|=4;
    }
}

void panel_led(unsigned id,unsigned blink,unsigned period,unsigned on,unsigned rgb) {
    if (id<4 && S.blinking && RAW<=40) {
        rgb=S.enhanced ? 0xff7f27 : 0xfff200;
        on=1;
    } else if (S.enhanced && (id<4 || id==23)) {
        unsigned level=id==23 ? (rgb&255) : rgb>>16;
        rgb=(level<<16) | (((level*127+127)/255)<<8) | ((level*39+127)/255);
    }
    ((void (*)(unsigned,unsigned,unsigned,unsigned,unsigned))0x15fa1)(id,blink,period,on,rgb);
}

// At 0xdbb6 the original interpolation has left edges in r2,r0 and t in s2.
// Preserve the original blend input, and keep the old path for other shifters.
__attribute__((naked)) void blend(void) {
    __asm__ volatile(
        "ldr r3, =" SESSION_LITERAL "\n"
        "ldr r3, [r3,#40]\n"
        "cbz r3, 1f\n"
        "push {r0,r1,r2,lr}\n"
        "vpush {d0,d1}\n"
        "mov r0,r1\n"
        "subs r1,r2,r0\n"
        "lsrs r1,r1,#2\n"
        "vmov.f32 s0,s2\n"
        "bl avemaria_hermite\n"
        "vmov.f32 s18,s0\n"
        "ldr r0,[sp,#20]\n"
        "ldr r1,[sp,#16]\n"
        "subs r1,r1,r0\n"
        "lsrs r1,r1,#2\n"
        "vldr s0,[sp,#8]\n"
        "bl avemaria_hermite\n"
        "vmov.f32 s16,s0\n"
        "vpop {d0,d1}\n"
        "pop {r0,r1,r2,lr}\n"
        "1: movw r3,#0x721\n"
        "bx r3\n");
}
_Static_assert(__builtin_offsetof(Session,hermite)==40,"blend offset");

#ifdef AVE_STANDALONE
#include "ave_scheduler.h"
#else
#include "ave_simulator.inc"
#endif
