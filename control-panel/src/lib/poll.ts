// One timer per subscriber. Pausing a hidden tab cancels scheduled work,
// and visibility changes never start a second copy of an in-flight read.
export function pollVisible(
  read: () => Promise<void>,
  delay: number | (() => number),
  immediate = true,
) {
  let closed = false,
    running = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (!closed && !document.hidden)
      timer = setTimeout(tick, typeof delay === "function" ? delay() : delay);
  }
  async function tick() {
    clearTimeout(timer);
    if (closed || running || document.hidden) return;
    running = true;
    try {
      await read();
    } finally {
      running = false;
      schedule();
    }
  }
  document.addEventListener("visibilitychange", tick);
  if (immediate) void tick();
  else schedule();
  return () => {
    closed = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", tick);
  };
}
