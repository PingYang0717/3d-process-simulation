// 除錯掛鉤集中在這裡：只在開發模式掛到 window（__renderer、__quality、__controls、__meshAt、__ghost、__handles）。
export function debugSet(name: '__renderer' | '__quality' | '__controls' | '__meshAt' | '__ghost' | '__handles', value: unknown) {
  if (import.meta.env.DEV) (window as unknown as Record<string, unknown>)[name] = value;
}
