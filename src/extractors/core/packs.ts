import { jsPack } from '../languages/js/pack.js';
import { neutralPack } from '../languages/neutral/pack.js';
import { pythonPack } from '../languages/python/pack.js';
import { PackRegistry } from './registry.js';

/**
 * The one place that knows which language packs exist. Adding a language is one line here
 *. Order matters: earlier packs win when merged answers disagree.
 */
export function defaultRegistry(): PackRegistry {
  return new PackRegistry().register(jsPack).register(pythonPack).register(neutralPack);
}

let shared: PackRegistry | undefined;

/**
 * The one registry the hub and the workers read from, built once. Callers only read it: a test
 * or tool that registers more packs builds its own with `defaultRegistry()` or `new PackRegistry()`.
 */
export function sharedRegistry(): PackRegistry {
  shared ??= defaultRegistry();
  return shared;
}
