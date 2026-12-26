import { useState } from "react";
import { ArrowUpRight, RotateCcw, Zap, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { write, errorMessage } from "@/lib/api";
import type { Benefit } from "@/lib/accounts";

const names = {
  boost: "Usage boost",
  fable: "Fable reset",
  session: "Five-hour reset",
  weekly: "Weekly reset",
  full: "Limit reset",
};
const fullDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const toLocal = (ms: number) =>
  new Date(ms - new Date(ms).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
function title(b: Benefit) {
  if (b.kind === "boost")
    return b.count + "× usage" + (b.suggested ? " offer" : "");
  return (
    names[b.kind] +
    (b.suggested
      ? " offer"
      : (b.count === 1 ? "" : "s") + " · " + b.count + " left")
  );
}
function ClaudeLink() {
  return (
    <a
      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
      href="https://claude.ai/settings/usage"
      target="_blank"
      rel="noopener noreferrer"
    >
      Open Claude Usage <ArrowUpRight size={13} />
    </a>
  );
}

export function ClaudeBenefits({
  items,
  now,
  authIndex,
  label,
  onSaved,
}: {
  items: Benefit[];
  now: number;
  authIndex: string;
  label: string;
  onSaved: (items: Benefit[]) => void;
}) {
  const [draft, setDraft] = useState<Benefit | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  function open(b?: Benefit) {
    setError("");
    setAdding(!b);
    setDraft(b ? { ...b } : { kind: "fable", count: 0, expiresAt: 0 });
  }
  async function save(count: number) {
    if (!draft || busy) return;
    setBusy(true);
    setError("");
    try {
      const { benefits } = await write<{ benefits: Benefit[] }>(
        "/integrations/benefits/save",
        "POST",
        { authIndex, kind: draft.kind, count, expiresAt: draft.expiresAt },
      );
      onSaved(benefits);
      setDraft(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const active = items.filter(
    (x) => x.expiresAt > now && (x.suggested || x.count > 0),
  );
  const hidden = items.filter(
    (x) => x.expiresAt > now && !x.suggested && x.count === 0,
  );
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t pt-4 lg:col-span-2">
      {active.map((b) => {
        const Icon = b.kind === "boost" ? Zap : RotateCcw;
        const hours = Math.ceil((b.expiresAt - now) / 3600000);
        const urgent = hours <= (b.kind === "boost" ? 48 : 24);
        return (
          <button
            type="button"
            key={b.kind + b.expiresAt}
            onClick={() => open(b)}
            className="flex min-w-0 items-center gap-2.5 rounded-md text-left hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              className={
                "grid size-8 shrink-0 place-items-center rounded-md " +
                (urgent
                  ? "bg-amber-300/10 text-amber-300"
                  : "bg-primary/10 text-primary")
              }
            >
              <Icon size={15} aria-hidden />
            </span>
            <span>
              <span className="flex flex-wrap items-baseline gap-x-2 text-xs font-medium">
                <span>{title(b)}</span>
                <span className="text-[10px] text-primary">
                  {b.suggested ? "Check availability" : "Edit reminder"}
                </span>
              </span>
              <span
                className={
                  "mt-1 block text-[11px] " +
                  (urgent ? "text-amber-300" : "text-muted-foreground")
                }
              >
                {b.kind === "boost" ? "Ends" : "Expires"}{" "}
                <time dateTime={new Date(b.expiresAt).toISOString()}>
                  {fullDate.format(b.expiresAt)}
                </time>
                {urgent &&
                  " · " + (hours === 1 ? "Under an hour" : hours + "h left")}
              </span>
            </span>
          </button>
        );
      })}
      <div className="flex flex-wrap items-center gap-4 sm:ml-auto">
        <ClaudeLink />
        <Button variant="outline" size="sm" onClick={() => open()}>
          <Plus size={14} />
          Track offer
        </Button>
      </div>
      <Dialog
        open={!!draft}
        onOpenChange={(v) => {
          if (!v && !busy) setDraft(null);
        }}
      >
        {draft && (
          <DialogContent className="max-h-[90dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                {adding
                  ? "Track a Claude offer"
                  : draft.suggested
                    ? "Check offer availability"
                    : "Edit reminder"}
              </DialogTitle>
              <DialogDescription>
                Check that Claude is signed in as {label}. Confirm the offer in
                Claude Usage before saving. CRAP can’t verify your eligibility
                or update the count after you use a reset.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-wrap gap-4">
              <ClaudeLink />
              {draft.article && (
                <a
                  className="text-xs hover:underline"
                  target="_blank"
                  rel="noopener noreferrer"
                  href={
                    "https://support.claude.com/en/articles/" + draft.article
                  }
                >
                  Offer terms ↗
                </a>
              )}
            </div>
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void save(draft.count);
              }}
            >
              <label className="grid gap-2 text-xs">
                Offer type
                <select
                  value={draft.kind}
                  disabled={!adding}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      kind: e.target.value as Benefit["kind"],
                      count: e.target.value === "boost" ? 2 : 0,
                    })
                  }
                >
                  {Object.entries(names).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-2 text-xs">
                {draft.kind === "boost"
                  ? "Usage multiplier"
                  : "Resets remaining"}
                <Input
                  type="number"
                  min={draft.kind === "boost" ? 2 : 1}
                  max={99}
                  required
                  value={draft.count || ""}
                  onChange={(e) =>
                    setDraft({ ...draft, count: Number(e.target.value) })
                  }
                />
              </label>
              <label className="grid gap-2 text-xs">
                Expires ({Intl.DateTimeFormat().resolvedOptions().timeZone})
                <Input
                  type="datetime-local"
                  required
                  readOnly={!adding}
                  min={toLocal(now)}
                  value={draft.expiresAt ? toLocal(draft.expiresAt) : ""}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      expiresAt: Date.parse(e.target.value),
                    })
                  }
                />
              </label>
              {draft.kind === "boost" && (
                <p className="quiet text-xs leading-relaxed">
                  Claude applies the boost automatically. CRAP shows the
                  reported quota unchanged.
                </p>
              )}
              {draft.kind === "fable" && (
                <p className="quiet text-xs leading-relaxed">
                  A Fable reset restores the weekly usage spent on Fable. Other
                  weekly usage stays unchanged. If your plan has a five-hour
                  limit, it refills too.
                </p>
              )}
              <p className="quiet text-xs leading-relaxed">
                For expiry alerts, enable Claude Promotions &amp; Resets in
                Telegram preferences. Saving a reminder never redeems a reset.
              </p>
              {error && (
                <p className="text-xs text-destructive" role="alert">
                  {error}
                </p>
              )}
              <div className="flex flex-wrap justify-end gap-2">
                {!adding && (
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void save(0)}
                  >
                    {draft.suggested ? "Dismiss offer" : "Stop tracking"}
                  </Button>
                )}
                <Button type="submit" disabled={busy}>
                  {busy ? "Saving…" : "Save reminder"}
                </Button>
              </div>
            </form>
            {adding && hidden.length > 0 && (
              <div className="grid gap-2 border-t pt-3 text-xs">
                <p className="quiet">Resume a dismissed reminder</p>
                {hidden.map((x) => (
                  <button
                    key={x.kind + x.expiresAt}
                    className="text-left hover:text-primary"
                    onClick={() => open(x)}
                  >
                    {names[x.kind]} · {fullDate.format(x.expiresAt)}
                  </button>
                ))}
              </div>
            )}
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
