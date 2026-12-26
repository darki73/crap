import { mergeResponseQuota } from "./quota-observations.mjs";
import { accountDisplayLabel, quotaClaimKey } from "./account-labels.mjs";

const hour = 3_600_000;
const labels = {
  boost: "Usage boost",
  fable: "Fable reset",
  weekly: "Weekly reset",
  session: "Five-hour reset",
  full: "Limit reset",
};
const formatDate = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

// Claude's usage feed reports allowance windows, not the owner's coupon balance.
// Catalog entries are invitations to check eligibility, never account entitlements.
const campaigns = [
  {
    kind: "boost",
    count: 2,
    plans: ["Pro", "Max", "Ultra", "Team", "Enterprise"],
    startsAt: Date.parse("2026-12-21T19:00:00Z"),
    expiresAt: Date.parse("2027-01-04T00:00:00Z"),
    article: "19096155-holiday-2026-usage-promotion",
  },
  {
    kind: "full",
    count: 0,
    plans: ["Pro", "Max", "Ultra", "Team", "Enterprise"],
    startsAt: Date.parse("2026-12-21T19:00:00Z"),
    expiresAt: Date.parse("2026-12-25T07:59:00Z"),
    article: "19096155-holiday-2026-usage-promotion",
  },
  {
    kind: "fable",
    count: 0,
    plans: ["Max", "Ultra", "Team", "Enterprise"],
    startsAt: Date.parse("2026-11-09T18:00:00Z"),
    expiresAt: Date.parse("2027-03-09T07:59:00Z"),
    article: "17506494-claude-fable-5-2-launch-offers",
  },
];

function sameOffer(a, b) {
  return a.kind === b.kind && a.expiresAt === b.expiresAt;
}

export function listBenefits(s, account, plan, now) {
  const saved = (s.trackedBenefits?.[account] || []).filter(
    (x) => x.expiresAt > now,
  );
  const available = campaigns
    .filter(
      (c) =>
        c.plans.includes(plan) &&
        c.startsAt <= now &&
        c.expiresAt > now &&
        !saved.some((x) => sameOffer(x, c)),
    )
    .map(({ kind, count, expiresAt, article }) => ({
      kind,
      count,
      expiresAt,
      article,
      suggested: true,
    }));
  return [...saved, ...available].sort((a, b) => a.expiresAt - b.expiresAt);
}

export function trackBenefit(s, account, input, now) {
  const { kind, count, expiresAt } = input;
  if (
    typeof kind !== "string" ||
    !Object.hasOwn(labels, kind) ||
    !Number.isInteger(count) ||
    count < 0 ||
    count > 99 ||
    (kind === "boost" && count === 1) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    expiresAt > now + 5 * 366 * 24 * hour
  )
    throw new Error("Check the type, quantity and future expiry date.");
  const records = (s.trackedBenefits ??= {});
  for (const key of Object.keys(records)) {
    records[key] = records[key].filter((x) => x.expiresAt > now);
    if (!records[key].length) delete records[key];
  }
  const saved = (records[account] ??= []);
  const current = saved.find((x) => sameOffer(x, input));
  if (!current && saved.length >= 16)
    throw new Error("At most 16 active reminders per account.");
  if (current) current.count = count;
  else saved.push({ kind, count, expiresAt });
  for (const pending of s.outbox || []) {
    if (
      pending.status === "pending" &&
      pending.benefitId === [account, kind, expiresAt].join(":")
    )
      pending.status = "superseded";
  }
}

export function benefitNotifications(s, files, now) {
  const candidates = [];
  const history = (s.benefitAlerts ??= {});
  for (const [key, state] of Object.entries(history)) {
    if (state.expiresAt <= now || now - state.lastSeen > 32 * 24 * hour)
      delete history[key];
  }
  for (const file of files || []) {
    if (file.provider !== "claude" || file.disabled || !file.auth_index)
      continue;
    const account = quotaClaimKey(
      "claude",
      file.id || file.name || file.auth_index,
    );
    const usage = mergeResponseQuota(
      s.quotaRefreshClaims?.[account]?.result,
      file.quota,
      now,
    );
    const label = accountDisplayLabel(file) || "Account";
    const fable = usage?.windows?.find((w) => w.label === "Weekly · Fable");
    const observed = fable?.observedAt ?? usage?.checkedAt;
    const fresh =
      (!usage?.usageError || fable?.source === "response") &&
      Number.isFinite(observed) &&
      observed <= now + 60_000 &&
      now - observed < 15 * 60_000 &&
      Number.isFinite(fable?.used) &&
      (!fable.resetAt || fable.resetAt > now);
    for (const item of listBenefits(s, account, usage?.plan, now)) {
      const { kind, expiresAt, count, suggested } = item;
      const id = [account, kind, expiresAt].join(":");
      const prior = history[id];
      const boost = kind === "boost";
      const left = expiresAt - now;
      const stage = (boost ? [48] : [2, 24, 168]).find((h) => left <= h * hour);
      const depleted =
        (suggested || count > 0) &&
        kind === "fable" &&
        (fresh ? fable.used >= 100 : prior?.depleted);
      const notes = [];
      if (!suggested && !count) {
        // Retain the revision when dismissed so resuming cannot reuse a sent key.
        if (prior?.count && !prior.suggested && !boost)
          notes.push("Last tracked reset cleared");
      } else {
        if (suggested && !prior) notes.push("Check your Claude offers");
        else if (
          !suggested &&
          (!prior || prior.suggested || count > prior.count)
        )
          notes.push(boost ? "Usage boost tracked" : "Reset tracked");
        else if (count < prior.count)
          notes.push(boost ? "Usage boost updated" : "Reset count decreased");
        if (stage && (!prior?.stage || stage < prior.stage))
          notes.push(
            "Expires within " + (stage === 168 ? "7 days" : stage + "h"),
          );
        if (depleted && !prior?.depleted) notes.push("Fable allowance used up");
      }
      const revision = (prior?.revision || 0) + (notes.length ? 1 : 0);
      history[id] = {
        count,
        expiresAt,
        stage,
        depleted,
        revision,
        suggested,
        lastSeen:
          prior?.lastSeen && now - prior.lastSeen < 24 * hour
            ? prior.lastSeen
            : now,
      };
      if (!notes.length) continue;
      const description = suggested
        ? (boost ? count + "× usage offer" : labels[kind] + " offer") +
          " · Check eligibility"
        : boost
          ? count + "× usage"
          : labels[kind] + " · " + count + " tracked";
      candidates.push({
        kind: "benefits",
        key: "benefits:" + id + ":" + revision,
        benefitId: id,
        page: "usage",
        expiresAt,
        text: [
          "CRAP · " + notes.join(" · "),
          "Claude · " + label,
          description,
          "Ends " + formatDate.format(expiresAt) + " UTC.",
          "Review in Claude Settings → Usage.",
        ].join("\n"),
      });
    }
  }
  return candidates;
}
