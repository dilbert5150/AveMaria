#include "avemaria.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>

#define PI2 6.28318530717958647692

static void fail(const char *msg, int line) {
    fprintf(stderr, "FAIL (line %d): %s\n", line, msg);
    exit(1);
}

#define CHECK(cond) do { if (!(cond)) fail(#cond, __LINE__); } while (0)

static void fill_sine(float *buf, unsigned n, double hz, double amp) {
    for (unsigned i = 0; i < n; ++i)
        buf[i] = (float)(amp * sin(PI2 * hz * (double)i / 44100.0));
}

static void test_invalid_args(void) {
    AveMaria s = {0};
    float hist[1920] = {0}, ratios[30] = {0};
    s.note = 900;
    s.valid = 1;

    CHECK(avemaria_update(NULL, hist, 440.0, AVEMARIA_CHROMATIC, 0, 50.0, 960, ratios) == -1);
    CHECK(avemaria_update(&s, hist, 440.0, AVEMARIA_CHROMATIC, 0, 50.0, 960, NULL) == -1);
    CHECK(avemaria_update(&s, hist, 440.0, AVEMARIA_CHROMATIC, 0, 50.0, 0, ratios) == -1);
    CHECK(avemaria_update(&s, hist, 440.0, AVEMARIA_CHROMATIC, 0, 50.0, 961, ratios) == -1);
    CHECK(avemaria_update(&s, hist, 440.0, AVEMARIA_CHROMATIC, 12, 50.0, 960, ratios) == -1);
    CHECK(avemaria_update(&s, hist, 440.0, 0x123, 0, 50.0, 960, ratios) == -1);
    CHECK(avemaria_update(&s, hist, 440.0, AVEMARIA_CHROMATIC, 0, -1.0, 960, ratios) == -1);
    CHECK(avemaria_update(&s, hist, 440.0, AVEMARIA_CHROMATIC, 0, 100.1, 960, ratios) == -1);
    CHECK(avemaria_update(&s, hist, 440.0, AVEMARIA_CHROMATIC, 0, NAN, 960, ratios) == -1);

    /* Invalid calls must not mutate state. */
    CHECK(s.note == 900 && s.valid == 1);
}

static void test_steady_450hz(void) {
    float hist[1920], ratios[30];
    fill_sine(hist, 1920, 450.0, 0.25);

    /* 100% strength: tightens to 1-cent tolerance, predicts near 440 Hz. */
    AveMaria s100 = {0};
    for (int i = 0; i < 30; ++i) {
        int n = avemaria_update(&s100, hist, 450.0, AVEMARIA_CHROMATIC, 0, 100.0, 960, ratios);
        CHECK(n == 30);
    }
    double hz100 = 450.0 * ratios[29];
    CHECK(s100.valid == 1 && s100.note == 900);
    CHECK(hz100 > 439.5 && hz100 < 441.0);

    /* 85% strength: 5-cent tolerance + 85% scaling leaves ~10 cents residual. */
    AveMaria s85 = {0};
    for (int i = 0; i < 40; ++i) {
        int n = avemaria_update(&s85, hist, 450.0, AVEMARIA_CHROMATIC, 0, 85.0, 960, ratios);
        CHECK(n == 30);
    }
    double hz85 = 450.0 * ratios[29];
    CHECK(hz85 > 441.5 && hz85 < 444.0);

    /* Dry return clears state. */
    CHECK(avemaria_update(&s100, hist, 450.0, AVEMARIA_CHROMATIC, 0, 0.0, 960, ratios) == 0);
    CHECK(s100.valid == 0 && s100.shift == 0.0 && s100.age == 0.0);
}

static void test_wobble_and_slide(void) {
    float hist_a[1920], hist_b[1920], hist_c[1920], ratios[30];
    const double c4 = 440.0 * pow(2.0, -9.0 / 12.0);
    const double hz47 = c4 * pow(2.0, 47.0 / 1200.0);
    const double hz53 = c4 * pow(2.0, 53.0 / 1200.0);
    const double hz70 = c4 * pow(2.0, 70.0 / 1200.0);

    fill_sine(hist_a, 1920, hz47, 0.25);
    fill_sine(hist_b, 1920, hz53, 0.25);
    fill_sine(hist_c, 1920, hz70, 0.25);

    /* Wobbling 47 <-> 53 cents above C4 must stay locked on C4 (0 cents). */
    AveMaria s = {0};
    for (int i = 0; i < 20; ++i) {
        const float *h = (i & 1) ? hist_b : hist_a;
        double hz = (i & 1) ? hz53 : hz47;
        CHECK(avemaria_update(&s, h, hz, AVEMARIA_CHROMATIC, 0, 85.0, 960, ratios) == 30);
        CHECK(s.valid == 1 && s.note == 0);
    }

    /* Slide to 70 cents above C4 (>62.5c threshold): 1st vote relaxes without switching. */
    double prev_shift = fabs(s.shift);
    double prev_age = s.age;
    CHECK(avemaria_update(&s, hist_c, hz70, AVEMARIA_CHROMATIC, 0, 85.0, 960, ratios) == 30);
    CHECK(s.note == 0 && s.waiting == 1 && s.pending == 100);
    CHECK(fabs(s.shift) < prev_shift);
    CHECK(s.age == prev_age);

    /* 2nd consecutive qualifying vote commits C#4 (100 cents) and resets age. */
    CHECK(avemaria_update(&s, hist_c, hz70, AVEMARIA_CHROMATIC, 0, 85.0, 960, ratios) == 30);
    CHECK(s.note == 100 && s.waiting == 0);
    CHECK(s.age < 0.03);
}

static void test_rejection_and_unlock(void) {
    float hist[1920], silent[1920] = {0}, ratios[30];
    fill_sine(hist, 1920, 450.0, 0.25);

    AveMaria s = {0};
    for (int i = 0; i < 10; ++i)
        CHECK(avemaria_update(&s, hist, 450.0, AVEMARIA_CHROMATIC, 0, 100.0, 960, ratios) == 30);
    CHECK(s.valid == 1 && fabs(s.shift) > 10.0);

    /* 1st & 2nd silent hops decay shift but keep valid=1. */
    double prev = fabs(s.shift);
    CHECK(avemaria_update(&s, silent, 450.0, AVEMARIA_CHROMATIC, 0, 100.0, 960, ratios) == 30);
    CHECK(s.valid == 1 && s.bad == 1 && fabs(s.shift) < prev);

    CHECK(avemaria_update(&s, NULL, 450.0, AVEMARIA_CHROMATIC, 0, 100.0, 960, ratios) == 30);
    CHECK(s.valid == 1 && s.bad == 2);

    /* 3rd consecutive rejection unlocks note and clears age. */
    CHECK(avemaria_update(&s, hist, 20.0, AVEMARIA_CHROMATIC, 0, 100.0, 960, ratios) == 30);
    CHECK(s.valid == 0 && s.bad == 3 && s.age == 0.0);
}

static void test_hermite(void) {
    float ring[10000];
    for (unsigned i = 0; i < 10000; ++i)
        ring[i] = (float)i * 0.001f;

    /* Exact endpoint interpolation and wrap-around. */
    CHECK(fabsf(avemaria_hermite(ring, 500, 0.0f) - ring[499]) < 1e-6f);
    CHECK(fabsf(avemaria_hermite(ring, 500, 1.0f) - ring[500]) < 1e-6f);
    CHECK(fabsf(avemaria_hermite(ring, 500, 0.5f) - 0.4995f) < 1e-5f);

    /* Wrap edges 0, 1, 9999 without out-of-bounds access. */
    CHECK(fabsf(avemaria_hermite(ring, 0, 0.0f) - ring[9999]) < 1e-6f);
    CHECK(fabsf(avemaria_hermite(ring, 0, 1.0f) - ring[0]) < 1e-6f);
    CHECK(fabsf(avemaria_hermite(ring, 1, 0.0f) - ring[0]) < 1e-6f);
    CHECK(fabsf(avemaria_hermite(ring, 9999, 1.0f) - ring[9999]) < 1e-6f);
}

int main(void) {
    test_invalid_args();
    test_steady_450hz();
    test_wobble_and_slide();
    test_rejection_and_unlock();
    test_hermite();
    printf("All AveMaria tests passed.\n");
    return 0;
}
