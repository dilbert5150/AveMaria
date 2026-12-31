#pragma once

// Zero-initialize before use. One update per 960 samples at 44100 Hz.
typedef struct {
    double shift, age, quality;
    int note, pending;
    unsigned valid, waiting, bad;
} AveMaria;

enum { AVEMARIA_MAJOR=0xab5, AVEMARIA_MINOR=0x5ad, AVEMARIA_CHROMATIC=0xfff };

// history is the preceding 1920 mono samples, or NULL during warmup.
// root: 0=C ... 11=B. strength: 0..100. frames: 1..960.
// Returns number of 32-sample ratios. Zero means route dry, -1 invalid.
int avemaria_update(AveMaria *s, const float *history, double hz,
                      unsigned scale, unsigned root, double strength,
                      unsigned frames, float ratios[30]);
// edge points to c in the 10000-sample circular buffer, t in [0,1].
float avemaria_hermite(const float *ring, unsigned edge, float t);
