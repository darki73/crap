import { createAccountUsageReader } from "./account-usage.mjs";
import { completeFreshQuota } from "./quota-observations.mjs";

// Only normalized quota fields are sent to the control service. Provider tokens
// remain in CLIProxy; its authenticated API-call facility supplies them upstream.
export function startQuotaCollector({
  upstream,
  managementKey,
  controlURL,
  token,
  readUsage,
  fetcher = fetch,
  now = Date.now,
  schedule = setTimeout,
  cancel = clearTimeout,
}) {
  const reader =
    readUsage ||
    createAccountUsageReader({
      upstreamURL: new URL(upstream),
      managementKey,
    });
  const delivered = new Map();
  let stopped = false;
  let timer;
  async function collect() {
    // Inspect the local passive snapshot frequently; the shared reader alone
    // admits provider calls and persists its five-minute / Retry-After limits.
    let nextDelay = 15_000;
    try {
      const response = await fetcher(
        new URL("/v8/management/credentials", upstream),
        {
          headers: { Authorization: `Bearer ${managementKey}` },
          redirect: "error",
        },
      );
      if (!response.ok) throw new Error("credential lookup failed");
      const { files = [] } = await response.json();
      for (const [id, entry] of delivered)
        if (now() - entry.at >= 300_000) delivered.delete(id);
      for (const account of files) {
        if (stopped) break;
        if (
          account.disabled ||
          !account.auth_index ||
          !["claude", "codex"].includes(account.provider)
        )
          continue;
        let snapshot;
        try {
          const usage = await reader(account.auth_index, {
            credentialSnapshot: account,
          });
          if (usage.nextAttemptAt > now())
            nextDelay = Math.min(nextDelay, usage.nextAttemptAt - now());
          snapshot = {
            plan: usage.plan || "",
            checkedAt: usage.checkedAt,
            windows: usage.windows || [],
            error:
              !!usage.usageError && !completeFreshQuota(usage, now(), 300_000),
          };
        } catch {
          snapshot = {
            plan: "",
            checkedAt: now(),
            windows: [],
            error: true,
          };
        }
        const body = JSON.stringify({
          accountId: account.id || account.name,
          provider: account.provider,
          ...snapshot,
        });
        if (delivered.get(account.auth_index)?.body === body) continue;
        const saved = await fetcher(new URL("/quotas", controlURL), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body,
          redirect: "error",
        });
        if (!saved.ok) throw new Error("quota persistence failed");
        delivered.set(account.auth_index, { body, at: now() });
      }
    } catch {
      console.warn(
        "Affinity quota collection unavailable; previous observations will age out.",
      );
    } finally {
      if (!stopped) {
        timer = schedule(collect, Math.max(1000, nextDelay));
        timer.unref?.();
      }
    }
  }
  void collect();
  return () => {
    stopped = true;
    cancel(timer);
  };
}
