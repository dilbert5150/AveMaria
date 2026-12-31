#include "avemaria.h"

static double clamp(double x, double lo, double hi) {
    return x<lo ? lo : x>hi ? hi : x;
}

// Small, bounded domains keep the standalone DSP independent of libm.
static double pitch(double hz) {
    double x=hz/440.0;
    int octave=0;
    while (x>1.4142135623730951) { x*=.5; ++octave; }
    while (x<.7071067811865475) { x*=2; --octave; }
    double z=(x-1)/(x+1), term=z, sum=z;
    for (int k=3;k<=21;k+=2) {
        term*=z*z;
        sum+=term/k;
    }
    return 900+1200*(octave+2.8853900817779268*sum);
}

// |x| <= 1.46 for smoothing, <= 0.067 for pitch ratios.
static double exponential(double x) {
    x*=.125;
    double y=1;
    for (int i=11;i>0;--i) y=1+x*y/i;
    y*=y;
    y*=y;
    return y*y;
}

static int nearest(double p, unsigned mask, unsigned root) {
    int n=(int)(p/100);
    if (100*n>p) --n;
    int lo=n, hi=n+1;
    while (!(mask & (1u<<((lo+120-(int)root)%12)))) --lo;
    while (!(mask & (1u<<((hi+120-(int)root)%12)))) ++hi;
    return 100*(p-100*lo<=100*hi-p ? lo : hi);
}

static int analyse(AveMaria *s, const float *x, double hz) {
    s->quality=0;
    if (!x || !(hz>=64 && hz<=1000)) return 0;
    double period=44100/hz;
    unsigned lag=(unsigned)period;
    if (period-lag>.5 || (period-lag==.5 && (lag&1))) ++lag;
    double mean=0, energy=0, ends=0, cross=0;
    for (unsigned i=0;i<1920;++i) mean+=x[i];
    mean/=1920;
    // The overlap energy counts all samples twice except the two ends.
    for (unsigned i=0;i<1920;++i) {
        double a=x[i]-mean;
        energy+=a*a;
        if (i<lag || i>=1920-lag) ends+=a*a;
        if (i>=lag) cross+=a*(x[i-lag]-mean);
    }
    s->quality=2*cross/(2*energy-ends+1e-12);
    return energy>1920*.003*.003 && s->quality>=.55;
}

static void step(AveMaria *s, const float *history, double hz,
                 unsigned scale, unsigned root, double strength) {
    const double dt=960.0/44100, release=exponential(-dt/.032);
    if (!analyse(s,history,hz)) {
        if (s->bad<3) ++s->bad;
        if (s->bad==3) { s->valid=0; s->age=0; }
        s->waiting=0;
        s->shift*=release;
        return;
    }
    s->bad=0;
    double p=pitch(hz);
    int candidate=nearest(p,scale,root);
    if (!s->valid) { s->note=candidate; s->valid=1; }
    if (candidate!=s->note && __builtin_fabs(p-s->note)>__builtin_fabs(p-candidate)+25) {
        if (!s->waiting || s->pending!=candidate) {
            s->waiting=1;
            s->pending=candidate;
            s->shift*=release;
            return;
        }
        s->note=candidate;
        s->age=0;
    }
    s->waiting=0;
    double boost=clamp((strength-85)/15,0,1);
    double tol=5-4*boost, err=s->note-p;
    double goal=clamp(err-clamp(err,-tol,tol),-115,115)*clamp((s->quality-.55)/.25,0,1);
    double tau=s->age<.12 ? .120 : .060+.120*clamp((s->age-.24)/.28,0,1);
    if (s->age<.12 && s->shift*goal<=0) s->shift*=release;
    s->shift+=(1-exponential(-dt/(tau*(1-.75*boost))))*(goal-s->shift);
    s->age+=dt;
}

int avemaria_update(AveMaria *s, const float *history, double hz,
                      unsigned scale, unsigned root, double strength,
                      unsigned frames, float ratios[30]) {
    if (!s || !ratios || !frames || frames>960 || root>=12 ||
        !(strength>=0 && strength<=100) ||
        (scale!=AVEMARIA_MAJOR && scale!=AVEMARIA_MINOR && scale!=AVEMARIA_CHROMATIC)) return -1;
    if (strength==0) {
        s->shift=s->age=s->quality=0;
        s->valid=s->waiting=s->bad=0;
        return 0;
    }
    double last=s->shift;
    step(s,history,hz,scale,root,strength);
    double delta=frames>1 ? (s->shift-last)/(frames-1) : 0;
    // Uniform steps in cents are a geometric progression in frequency.
    double factor=strength*(.6931471805599453/120000);
    double r=exponential(last*factor), mult=frames>32 ? exponential(32*delta*factor) : 1;
    unsigned j=0;
    for (unsigned k=0;k<frames;k+=32) {
        ratios[j++]=(float)r;
        r*=mult;
    }
    return (int)j;
}

float avemaria_hermite(const float *ring, unsigned i, float t) {
    float a=ring[i>=2 ? i-2 : i+9998], b=ring[i ? i-1 : 9999];
    float c=ring[i], d=ring[i==9999 ? 0 : i+1];
    return b+.5f*t*(c-a+t*(2*a-5*b+4*c-d+t*(3*(b-c)+d-a)));
}
