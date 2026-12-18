export function backoff(attempt: number, random = Math.random) {
  return Math.floor(random() * Math.min(60000, 1000 * 2 ** Math.min(attempt, 10)))
}
export class GapDetector {
  constructor(
    private last = Date.now(),
    readonly threshold = 15000,
  ) {}
  tick(time = Date.now()) {
    const gap = time - this.last
    this.last = time
    return gap > this.threshold || gap < 0
  }
}
