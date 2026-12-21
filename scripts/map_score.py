"""The nice weather score on numpy arrays, mirroring public/score.js (CURVES and niceScore).
Shared by build-map.py and rescore-map.py: keep in step with public/score.js."""
import numpy as np

# public/score.js CURVES: straight lines between points, flat past the ends.
CURVES = {
    "high": [(15, 0), (32, 12), (40, 27), (45, 38), (50, 52), (55, 70), (60, 86), (65, 96), (68, 100), (78, 100),
             (82, 94), (84, 81), (88, 57), (92, 41), (97, 22), (105, 5), (112, 0)],
    "rain": [(1, 0.8), (2, 0.73), (6, 0.6), (12, 0.45), (25, 0.32)],
    "clouds": [(40, 1), (50, 0.97), (75, 0.88), (100, 0.76)],
    "humidity": [(60, 1), (64, 0.9), (68, 0.72), (72, 0.58), (76, 0.48)],
    "wind": [(11, 1), (15, 0.84), (20, 0.55), (28, 0.3)],
    "night": [(30, 0.9), (50, 1), (68, 1), (78, 0.9)],
}
MONTH_DAYS = np.array([31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31])


def curve(name, x):
    xs, ys = zip(*CURVES[name])
    return np.interp(x, xs, ys)


def day_score(hi_f, low_f, dew_f, rain_pct, rain_mm, cloud, mph):
    """public/score.js niceScore, unrounded, on arrays."""
    warm = np.clip((hi_f - 66) / 8, 0, 1)
    return (curve("high", hi_f)
            * (1 - rain_pct / 100 * (1 - curve("rain", rain_mm)))
            * curve("clouds", cloud)
            * (1 - warm * (1 - curve("humidity", dew_f)))
            * curve("wind", mph)
            * curve("night", low_f))


# How much days within a month vary: the highs' standard deviation in °F, January to December
# (fitted to the zip pages' monthly scores).
HIGH_SD = [11, 13, 12, 12, 11.5, 10.5, 9, 9.5, 11, 12, 12, 12]
# Seven equally likely days, coldest to warmest (midpoints of a bell curve's sevenths).
SPREAD = [-1.47, -0.79, -0.37, 0, 0.37, 0.79, 1.47]


def score(hi, low, dew, wet, precip, cloud, wind_kmh):
    """The average score of each month's days, from monthly averages shaped (12, rows, cols):
    °C, wet days %, mm of precipitation a month, cloud %, km/h. A zip page averages the scores of
    real days, which isn't the score of an average day, so this scores a spread of days instead."""
    f = lambda c: c * 9 / 5 + 32
    by_month = lambda v: np.asarray(v).reshape(12, 1, 1)
    wet_days = np.maximum(wet / 100 * by_month(MONTH_DAYS), 0.5)
    total = 0
    for z in SPREAD:
        off = z * by_month(HIGH_SD)
        total = total + day_score(f(hi) + off, f(low) + 0.7 * off, f(dew) + 0.7 * off, wet, precip / wet_days, cloud, wind_kmh / 1.609344)
    return total / len(SPREAD)
