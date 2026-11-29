// usage: node --import ./register.mjs bench.mjs
import { register } from 'node:module';
register('./hooks.mjs', import.meta.url);
