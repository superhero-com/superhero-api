function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** `part` as a share of `whole`, 0-100 with one decimal; 0 when `whole` is 0. */
export function pct(part: number, whole: number): number {
  return whole > 0 ? round1((part / whole) * 100) : 0;
}
