// Exhaust of the two EJ200 engines (eurofighter.js): one box around both jets, ray-marched in jet space, one draw call, no textures.
// The flow is axisymmetric and mirrored (|x|), so one density function serves both engines: a violet shear layer at the lip, an
// orange body that thins out backwards, a pale core and shock diamonds (cell length shrinks downstream, longer up high where the
// jet is under-expanded). Dry thrust shows only the glowing turbine face and liner seen through the nozzle. The nozzle wall is
// solved analytically: light from inside leaves through the exit plane only. Emission is linear HDR, so it is pale by day and
// blooms at dusk by itself.
import { THREE } from './ctx.js';

const VS = /* glsl */`
uniform float uLen; varying vec3 vL; flat varying vec3 vC;
#include <common>
#include <logdepthbuf_pars_vertex>
void main() {
  vec3 p = position; p.z = p.z > 7.5 ? 7.3 + uLen : p.z;
  vL = p; vC = (inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  #include <logdepthbuf_vertex>
}`;
const FS = /* glsl */`
uniform float uLen, uAb, uDry, uT, uCell, uGain, uR, uN; varying vec3 vL; flat varying vec3 vC;
#include <common>
#include <logdepthbuf_pars_fragment>
const float X0 = 0.52, Y0 = -0.10, ZF = 6.72, ZE = 7.30;                      // engine axis, turbine face, nozzle exit
vec2 ax(vec3 p) { return vec2(abs(p.x) - X0, p.y - Y0); }
void main() {
  #include <logdepthbuf_fragment>
  vec3 rd = normalize(vL - vC);
  vec3 hi = vec3(1.14, 0.52, ZE + uLen), lo = vec3(-1.14, -0.72, ZF), m = max((hi - vL) / rd, (lo - vL) / rd);
  float t1 = min(m.x, min(m.y, m.z)), tE = (ZE - vL.z) / rd.z;               // box exit; crossing of the exit plane
  bool lip = length(ax(vL + rd * tE)) < uR;                                    // the ray goes through one of the two openings
  vec3 c = vec3(0.0);
  vec3 hot = mix(vec3(0.55, 0.05, 0.006), vec3(1.0, 0.42, 0.11), clamp(uDry * 0.55 + uAb, 0.0, 1.0));
  float glow = uDry * uDry * 0.5 + uAb * 5.0;
  float t0 = 0.0;
  if (rd.z < 0.0) {                                                            // looking into the nozzles from behind
    if (lip) {
      vec3 e = vL + rd * max(tE, 0.0); vec2 a = ax(e), v = vec2(e.x < 0.0 ? -rd.x : rd.x, rd.y);
      float A = dot(v, v), B = dot(a, v), C = dot(a, a) - 0.168, tw = A > 1e-6 ? (-B + sqrt(max(B * B - A * C, 0.0))) / A : 1e3, zw = e.z + rd.z * tw;
      if (zw > ZF) c += hot * glow * 0.34 * exp(-(zw - ZF) * 3.2);             // liner wall, lit by the flame
      else { vec3 f = e + rd * ((ZF - e.z) / rd.z); vec2 b = ax(f); float r = length(b) / 0.41, an = atan(b.y, b.x);
        c += hot * glow * (0.35 + 0.65 * smoothstep(0.16, 0.05, abs(r - 0.62)) + 0.35 * smoothstep(0.25, 0.75, sin(an * 12.0)) * smoothstep(0.7, 0.4, r)) * smoothstep(0.22, 0.34, r + 0.34 * uAb); }   // flame holder ring, cone in the middle (outshone in reheat)
    }
    t1 = min(t1, max(tE, 0.0));                                                // the flow itself starts at the exit plane
  } else { if (lip) t1 = 0.0; t0 = max(tE, 0.0); }                             // from ahead: behind the petals
  if (uAb > 0.003 && t1 > t0) {
    float dt = (t1 - t0) / uN, t = t0 + dt * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    vec3 e = vec3(0.0);
    for (int i = 0; i < 16; i++, t += dt) {
      if (float(i) >= uN) break;
      vec3 p = vL + rd * t; vec2 a = ax(p); float u = p.z - ZE, s = u / uLen;
      if (s < 0.0 || s > 1.0) continue;
      float tu = sin(u * 7.0 - uT * 71.0 + a.x * 13.0) * sin(u * 4.3 - uT * 53.0 + a.y * 15.0 + p.x);      // turbulence racing downstream
      float r = length(a) * (1.0 + 0.05 * tu * s), k = u / uCell, ph = k * (1.0 + 0.05 * k) - 0.62;       // shock cells
      float R = uR * (0.98 - 0.30 * s + 0.07 * cos(6.2832 * ph) * exp(-k * 0.5)), q = r / R, f = 1.0 - s;
      float cell = 0.5 + 0.5 * cos(6.2832 * ph), body = exp(-q * q * 2.2) * f * f * f * (1.0 + 0.35 * tu * s) * mix(1.0, 0.65 + 0.7 * cell, exp(-k * 0.6));
      float core = exp(-q * q * 7.0) * f * f * f;
      float d = abs(fract(ph + 0.5) - 0.5) * uCell, dia = smoothstep(1.0, 0.0, d / (0.38 * uCell) + r / (uR * 0.56)) * exp(-k * 0.85) * step(-0.5, ph);   // (three to four, then they melt into the core)
      float lay = exp(-pow((q - 0.92) / 0.16, 2.0)) * exp(-s * 6.5);
      e += vec3(1.0, 0.30, 0.055) * body * 0.95 + vec3(1.0, 0.44, 0.17) * core * 1.9 + vec3(1.0, 0.60, 0.30) * dia * 2.6 + vec3(0.30, 0.26, 1.0) * lay * 0.42;
    }
    c += e * dt * uAb * uGain;
  }
  gl_FragColor = vec4(c, 0.0);
}`;
export function makePlume() {
  const geo = new THREE.BoxGeometry(2.28, 1.24, 1).translate(0, -0.10, 0), p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) p.setZ(i, p.getZ(i) < 0 ? 6.72 : 9);
  const U = { uLen: { value: 5 }, uAb: { value: 0 }, uDry: { value: 0 }, uT: { value: 0 }, uCell: { value: 0.95 }, uGain: { value: 1 }, uR: { value: 0.42 }, uN: { value: 16 } };
  const m = new THREE.Mesh(geo, new THREE.ShaderMaterial({ uniforms: U, vertexShader: VS, fragmentShader: FS, transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor }));
  m.frustumCulled = false; m.castShadow = m.receiveShadow = false; m.renderOrder = 7; m.name = 'ef-plume';
  // eng: 0..1 dry, 1..1.5 reheat; noz: petals 0 closed .. 1 open; alt (m)
  m.update = (t, ab, dry, noz, alt, night, low) => {
    m.visible = dry > 0.25 || ab > 0.003; if (!m.visible) return;
    const flick = 1 + 0.035 * Math.sin(t * 47) + 0.025 * Math.sin(t * 83 + 1), h = Math.min(1, Math.max(0, alt / 12000));
    U.uN.value = low ? 7 : 16;   // (march steps)
    U.uT.value = t % 100; U.uAb.value = ab * (1 + 1.5 * (flick - 1)); U.uDry.value = dry; U.uR.value = 0.395 + 0.075 * noz;
    U.uLen.value = (2.6 + 3.4 * ab) * (1 + 0.5 * h) * flick; U.uCell.value = 0.92 * (1 + 0.45 * h) * (0.8 + 0.2 * ab) * 0.85; U.uGain.value = 2.6 * (1 - 0.45 * night);
  };
  return m;
}
