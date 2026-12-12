// 對照腳本共用的小工具。
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(a: T[]) => a[Math.floor(next() * a.length)] };
}

let failures = 0;
export function ok(cond: boolean, msg: string) {
  if (!cond) {
    failures++;
    console.log(`  ✗ ${msg}`);
  }
  return cond;
}
export function section(name: string) {
  console.log(`\n■ ${name}`);
}
export function pass(msg: string) {
  console.log(`  ✓ ${msg}`);
}
export const failed = () => failures;
export const time = <T>(fn: () => T): [T, number] => {
  const t = performance.now();
  const r = fn();
  return [r, performance.now() - t];
};
export function eqBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
