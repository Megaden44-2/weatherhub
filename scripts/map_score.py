"""The nice weather score on numpy arrays, mirroring public/score.js niceScore.
Shared by build-map.py and rescore-map.py: keep in step with public/score.js."""
import numpy as np


def score(feels, low, dew, wet, cloud, wind_kmh):
    """public/score.js niceScore, on arrays (°C, %, km/h in). low is the overnight low."""
    f = feels * 9 / 5 + 32
    lf = low * 9 / 5 + 32
    d = dew * 9 / 5 + 32
    mph = wind_kmh / 1.609344
    c10 = lambda x: np.clip(x, 0, 10)
    t = np.where((f >= 68) & (f <= 80), 10, np.where(f < 68, c10((f - 45) / 23 * 10), c10((95 - f) / 15 * 10)))
    h = c10((75 - d) / 20 * 10)
    r = c10(10 * (1 - wet / 60))
    c = np.where(cloud < 10, 8 + cloud / 5, np.where(cloud <= 30, 10, 10 - 7 * (cloud - 30) / 70))
    w = np.where(mph <= 10, 10, c10((30 - mph) / 20 * 10))
    # Overnight low: 10 from 55 to 68°F, 0 at 35°F and 80°F.
    n = np.where((lf >= 55) & (lf <= 68), 10, np.where(lf < 55, c10((lf - 35) / 20 * 10), c10((80 - lf) / 12 * 10)))
    return 2.5 * t + 1 * n + 1.5 * h + 2.5 * r + 1.5 * c + 1 * w
