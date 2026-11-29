# Physics test bench (node)

Runs the game's real flight model (`flightStep` from `src/flight.js`) headless in node and compares
performance figures with Eurofighter-like targets. Also probes the wind field of `src/environment.js`.

```sh
cd tools/physics
npm install                                   # three@0.170.0, local to this folder only (git-ignored)
node --import ./register.mjs bench.mjs        # flight-model benchmark table
node --import ./register.mjs wind_probe.mjs   # wind/turbulence field + building-collision sanity checks
```

## How the browser modules run in node
The game is plain browser ES modules: `src/ctx.js` does `import * as THREE from 'three'`, which the browser
resolves through the import map in `index.html`. Node has no import map, so `register.mjs` registers
`hooks.mjs` (via `node:module` `register`) **before** anything is imported (`--import ./register.mjs`):

- `resolve`: bare `three` → `tools/physics/node_modules/three/build/three.module.js`
  (`three/addons/*` → `examples/jsm/*`)
- `load`: every `src/**/*.js` is loaded with `format: 'module'` (the project root has no `package.json`)

`setup.mjs` adds a few browser globals (`window`, a dummy `document`, `innerWidth` …) and `loadData(name)`,
which evaluates a `data/<name>.js` classic script (sets `window.TERRAIN`, `window.BUILDINGS` …).

## Files
- `bench.mjs` – scenarios (take-off, top speed, turn, stall, climb, roll, energy bleed, landing) on flat
  ground with zero wind; prints `metric | sim | target | OK/!` (OK = within ±20 % / inside the range).
- `wind_probe.mjs` – samples `ctx.windAt` over the real map, checks the runway calm zone, gust smoothness,
  `ctx.buildingHit` consistency and a fake low pass through Innsbruck (must crash).
- `RECOMMENDATIONS.md` – tuning suggestions for `src/flight.js` derived from the bench.

Options: `--set Cd0=0.04,rollRateMax=250d` overrides exported `FM` constants (suffix `d` = degrees);
`--flight=/abs/path/variant.mjs` benches a modified copy of flight.js (rewrite its `./ctx.js` / `./jet.js`
imports to absolute `file://…/src/…` URLs); `--json` prints the rows as JSON.
