# Flight-model tuning recommendations (src/flight.js)

Measured with `node --import ./register.mjs bench.mjs` (flat ground at 0 m, no wind, seeded RNG).
Every recommendation below was verified by running the bench on a patched copy:
`bench.mjs --flight=<patched copy> --set rollRateMax=250d,Cd0=0.04`.

The current model is already good. Take-off, top speed, sustained turn, G/α limits, stall, approach and
landing all fall in the Eurofighter-like target bands. Four things are worth changing.

## 1. Neutral-stick flight-path hold ignores thrust (important for landing)
`CLreq` asks the wing for all of the commanded normal load, but at α > 0 the thrust adds `T·sin α`
normal to the flight path. With neutral stick the jet climbs away. On a 260 km/h approach at 55 % throttle,
γ drifts **+8.4° in 10 s (+68 m)**. Starting a −3 m/s final with neutral stick, the jet was at +30 m/s
vertical speed after a minute. Fade the thrust term out with stick deflection, so that full stick still
gives 9 G of aero load (`gLoad`):

```js
// airStep(), replace
const CLreq = nzCmd * W / Math.max(qbar * FM.S, 1);
// with
const CLreq = (nzCmd * W - s.thrust * Math.sin(alpha) * (1 - Math.abs(pe))) / Math.max(qbar * FM.S, 1);
```
Result: drift 8.4° → 1.4° (260 km/h, with throttle far above trim) and 1.1° → 0.4° (600 km/h). Max G is
unchanged (9.03).

## 2. Drag: lower `Cd0`, steeper transonic wave drag
`Cd0 = 0.05` is about double a clean Typhoon's. It makes subsonic excess power low: Ps at 1100 km/h is only
183 m/s (real figure about 300). The current wave drag (+0.016) is what keeps M1.2 at low level. Move the
drag from `Cd0` into the transonic rise:

```js
FM.Cd0: 0.05 → 0.04
const waveCd = M => 0.028 * smooth(0.85, 1.05, M) - 0.008 * smooth(1.15, 1.8, M);   // was 0.016·smooth(0.86,1.04) − 0.004·smooth(1.1,1.6)
```
| metric | now | recommended | target |
|---|---|---|---|
| Ps 600 / 900 / 1100 km/h (AB, 1000 m) | 159 / 202 / 183 m/s | 170 / 232 / 210 m/s | > 167 / 230–320 / 250–320 |
| max level dry 1000 m | 1053 km/h (M0.87) | 1103 km/h (M0.91) | 1050–1250 |
| max level AB 1000 m | 1434 km/h | 1392 km/h (M1.15) | 1300–1480 |
| max level AB 5000 m | 1766 km/h | 1716 km/h (M1.48) | 1500–1900 |
| sustained turn 600 km/h AB / dry | 20.0 / 14.7 °/s | 20.3 / 15.5 °/s | 15–22 / 11–17 |

`Cd0 = 0.035` gives better climb (Ps 248 m/s at 900 km/h) but 2049 km/h at 5000 m, which is too fast. 0.04 is
the balance point. To push Ps further toward 300 m/s, also raise `thrustDry` to 130000 and the wave peak to
0.032.

## 3. Roll rate
`rollRateMax: 200° → 250°/s`. Peak roll at 600 km/h goes from 200 to 250 °/s (Typhoon about 250), 360° in
1.62 s. At 300 km/h it is 196 °/s, still limited by the `qbar/7000` authority, which is fine.

## 4. Smaller things (optional)
- **Rotation**: lift-off with AB is 314 km/h after a 250 km/h rotation, because the ground pitch rate is
  4°/s (`groundStep`, `4 * DEG * h`). 6°/s gives 298 km/h but shortens the AB take-off roll to 267 m.
  5°/s is a reasonable compromise. The take-off roll is 305 m with AB and 491 m dry (targets 300–700 m and
  500–1100 m).
- **Turbulence**: `ctx.turbulence` from environment.js is 0 over the valley and up to about 0.95 in the lee
  of the Nordkette. With the OU rate noise in `airStep` that gives ±0.5 G bumps at 2600 m (wind_probe.mjs).
  This feels about right. If it is too harsh, scale `s.turb.z` noise from 0.16 down to 0.12.
- **Speed bleed**: a 7 G level turn from 850 km/h gains 10–15 km/h/s with AB and loses 9–13 km/h/s dry.
  Sustained AB load at 900 km/h is 8.6–8.8 G. This is plausible for T/W > 1, and it is a game, so no change.
- **Display**: `gLoad` = aero normal load only (thrust excluded). That is correct for "felt" G.

## Not changing (already in band)
- α limit 24°, max G 9.0, 1 G α-limit speed 230 km/h (gear up) / 221 km/h (gear down), approach AoA 12.6° at
  260 km/h with 16 % throttle.
- Landing: −3 m/s touchdown is OK, with a 676 m roll on wheel brakes. −8 m/s gives "Hard landing!".
