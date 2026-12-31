// Test-only adapter for the recorded stock shifter positions.
#include "../src/avemaria.h"

typedef struct { float left, right, t, mix; } Read;
typedef struct { float sample, gain[2], output; } Frame;

unsigned replay(float *ring, unsigned write, Frame *frames, unsigned count,
                const Read *reads) {
    const Read *r=reads;
    for (unsigned i=0;i<count;++i) {
        Frame *f=frames+i;
        ring[write]=f->sample;
        if (++write==10000) write=0;
        f->output=0;
        for (unsigned h=0;h<2;++h) {
            if (f->gain[h]<=0) continue;
            float a=avemaria_hermite(ring,(unsigned)r->left,r->t);
            float b=avemaria_hermite(ring,(unsigned)r->right,r->t);
            f->output+=(b+(a-b)*r->mix)*f->gain[h];
            ++r;
        }
    }
    return (unsigned)(r-reads);
}
