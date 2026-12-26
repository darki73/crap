import { expect, it, vi, afterEach } from "vitest";
import { pollVisible } from "./poll";
import { api, write } from "./api";
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("coalesces status, isolates cancelled readers and discards responses crossing a write", async () => {
  let resolve!: (response: Response) => void;
  const first = new Promise<Response>((done) => {
    resolve = done;
  });
  const request = vi
    .fn()
    .mockReturnValueOnce(first)
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ value: 2 }));
  vi.stubGlobal("fetch", request);
  const abort = new AbortController();
  const left = api("/integrations", { signal: abort.signal });
  const right = api("/integrations");
  expect(request).toHaveBeenCalledTimes(1);
  abort.abort();
  await write("/integrations/update", "POST", {});
  resolve(Response.json({ value: 1 }));
  await expect(left).rejects.toMatchObject({ name: "AbortError" });
  expect(await right).toEqual({ value: 2 });
  expect(await api("/integrations")).toEqual({ value: 2 });
  expect(request).toHaveBeenCalledTimes(3);
});
it("pauses hidden tabs and resumes exactly once without overlapping reads", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const read = vi.fn(async () => {});
  const stop = pollVisible(read, 100);
  await vi.advanceTimersByTimeAsync(500);
  expect(read).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  await vi.advanceTimersByTimeAsync(500);
  expect(read).toHaveBeenCalledTimes(2);
});
