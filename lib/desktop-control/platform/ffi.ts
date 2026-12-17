// Minimal structural types for the koffi FFI module. Loading is lazy so this
// module can be imported on every platform (and in tests with injected FFI).

import { createRequire } from "node:module";

// koffi functions accept heterogeneous out-parameters and return values.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type KoffiFn = (...args: any[]) => any;

export interface KoffiLibrary {
  func(name: string, ret?: unknown, args?: readonly unknown[]): KoffiFn;
}

export interface KoffiLike {
  load(path: string): KoffiLibrary;
  struct(name: string, definition: Record<string, unknown>): unknown;
}

export function loadKoffi(): KoffiLike {
  const require = createRequire(import.meta.url);
  return require("koffi") as KoffiLike;
}
