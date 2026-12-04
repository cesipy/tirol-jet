// perf.js quality auto-detection: GPU renderer strings (Chrome/ANGLE on macOS + Windows D3D11, Firefox, Linux Mesa) -> level.
import { tryImport, assertImports } from '../lib/setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mod, err } = await tryImport('perf.js');
const skip = err || undefined;
const lvl = (gpu, o = {}) => mod.detectLevel(gpu, { cores: 8, pixels: 2560 * 1440, ...o });

test('Apple Silicon -> medium (Retina at 1.25x), 4-core -> low', { skip }, () => {
  assert.equal(lvl('ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)', { cores: 10, pixels: 3024 * 1964 }), 'medium');
  assert.equal(lvl('Apple M2'), 'medium');
  assert.equal(lvl('Apple GPU'), 'medium');
  assert.equal(lvl('Apple M1', { cores: 4 }), 'low');
});
test('NVIDIA: RTX -> high, xx50 / GTX 16 / 1060-1080 -> medium, MX / GT / 1050 -> low', { skip }, () => {
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'high');
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11 vs_5_0 ps_5_0, D3D11)', { pixels: 3840 * 2160 }), 'high');
  assert.equal(lvl('NVIDIA GeForce RTX 3080/PCIe/SSE2'), 'high');
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA RTX A4000 Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'high');
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Laptop GPU Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)', { pixels: 3840 * 2160 }), 'medium');   // 4K: mid RTX stays medium
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA GeForce GTX 1070 Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA GeForce GTX 1050 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'low');
  assert.equal(lvl('ANGLE (NVIDIA, NVIDIA GeForce MX450 Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'low');
  assert.equal(lvl('NVIDIA GeForce GTX 980, or similar'), 'medium');   // Firefox (bucketed names)
});
test('AMD: RX 6700+ / 7700+ -> high, RX 5500-6600 / 580 -> medium, APU iGPU -> medium (680M/780M) or low', { skip }, () => {
  assert.equal(lvl('ANGLE (AMD, AMD Radeon RX 6800 XT Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'high');
  assert.equal(lvl('AMD Radeon RX 7900 XTX (navi31, LLVM 16.0.6, DRM 3.54, 6.5.0)'), 'high');
  assert.equal(lvl('ANGLE (AMD, AMD Radeon RX 9070 XT Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'high');
  assert.equal(lvl('ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (AMD, Radeon RX 580 Series Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (AMD, AMD Radeon 780M Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'low');
  assert.equal(lvl('ANGLE (AMD, AMD Radeon(TM) Vega 8 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'low');
});
test('Intel: Arc A7xx / B5xx -> high, Arc A3xx / Xe / Arc iGPU -> medium, UHD / HD -> low', { skip }, () => {
  assert.equal(lvl('ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'high');
  assert.equal(lvl('ANGLE (Intel, Intel(R) Arc(TM) A380 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', { cores: 4 }), 'low');
  assert.equal(lvl('ANGLE (Intel, Intel(R) Arc(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'medium');
  assert.equal(lvl('ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'low');
  assert.equal(lvl('Intel(R) Iris(TM) Plus Graphics 655'), 'low');   // older Intel Macs
});
test('software / mobile / unknown', { skip }, () => {
  assert.equal(lvl('Google SwiftShader'), 'low');
  assert.equal(lvl('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)'), 'low');
  assert.equal(lvl('Microsoft Basic Render Driver'), 'low');
  assert.equal(lvl('Adreno (TM) 740'), 'low');
  assert.equal(lvl('Mali-G78'), 'low');
  assert.equal(lvl(''), 'medium');
  assert.equal(lvl('', { cores: 2 }), 'low');
});
await assertImports(test);
