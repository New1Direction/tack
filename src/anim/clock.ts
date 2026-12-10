import { FPS } from "./state.ts";

// Schedule against monotonic deadlines. A late wake-up drops its missed frames
// instead of bursting updates or adding the render time to every interval.
export function frameClock(draw: () => void, period = 1000 / FPS): () => void {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  let stopped = false;
  function schedule() {
    const now = performance.now();
    const next = start + (Math.floor((now - start) / period) + 1) * period;
    timer = setTimeout(() => {
      draw();
      if (!stopped) schedule();
    }, Math.ceil(next - now));
  }
  schedule();
  return () => { stopped = true; clearTimeout(timer); };
}
