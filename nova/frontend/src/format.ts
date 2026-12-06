// Display helpers. No clock reads and no React here, so they are tested with node:test.

export const NOT_AVAILABLE = "–";

/** 4200 -> "4.2 s", 125000 -> "2 m 05 s", null -> "–". Never turns a missing value into "0". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return NOT_AVAILABLE;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const totalSeconds = Math.round(s);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const rest = totalSeconds % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")} m`;
  return `${m} m ${String(rest).padStart(2, "0")} s`;
}

/** 0.75 -> "75%", null -> "–". */
export function formatShare(share: number | null | undefined): string {
  return share === null || share === undefined ? NOT_AVAILABLE : `${Math.round(share * 100)}%`;
}

/** An ISO time as a local date and time; the original stays available as a tooltip. */
export function formatTime(iso: string | null | undefined, locale?: string): string {
  if (!iso) return NOT_AVAILABLE;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return NOT_AVAILABLE;
  return d.toLocaleString(locale, { dateStyle: "medium", timeStyle: "medium" });
}

/** "Hello" + ms difference for a table cell: "12:01:05 (+4.2 s)". */
export function withOffset(iso: string | null | undefined, offsetMs: number | null | undefined): string {
  if (!iso) return NOT_AVAILABLE;
  const time = new Date(iso);
  const clock = Number.isNaN(time.getTime()) ? NOT_AVAILABLE : time.toLocaleTimeString(undefined, { timeStyle: "medium" });
  return offsetMs === null || offsetMs === undefined ? clock : `${clock} (+${formatDuration(offsetMs)})`;
}

/** Only web links become links. */
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** "3 of 4 incidents (75%)", or what is missing. */
export function describeShare(b: { eligible: number; before: number; share: number | null; noResponderYet: number }): string {
  if (b.share === null) return b.noResponderYet > 0 ? "No responder seen yet" : "No incidents yet";
  return `${b.before} of ${b.eligible} (${formatShare(b.share)})`;
}
