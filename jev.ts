// jev: a small model behind a decisions API, which answers any number of yes/no questions about one
// piece of text for the price of one call. Where the API is and which key it takes are the instance's
// `decisions` setting (agent/config.ts). The egress check (agent/egress.ts), the moderation addon and
// instances' own checks use it.

import { config } from "./agent/config.ts";

export const MODEL = "jev-1.13";

/** One call to the decisions API, returning its answers. The API makes one provider attempt per
 *  request, so a provider that's down shows up here as 502s, and backing off for each makes for long
 *  waits. Preferring a steady provider (`prefer`) avoids most of them, with the rest as a fallback. A
 *  502 can name the provider that failed (`failedHeader`), and is then retried at once without that
 *  provider; 429s and other 5xx back off. */
export async function decisions(model: string, request: { questions: unknown; state: unknown }): Promise<any> {
  const api = config().decisions;
  if (!api) throw new Error("no decisions API configured: jev needs the instance's `decisions` setting");
  const blocked = new Set<string>();
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(api.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env[api.key]}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        ...request,
        ...(api.prefer?.length && { provider_order: api.prefer }),
        ...(blocked.size && { providers_blocked: [...blocked] }),
      }),
    });
    if (res.ok) return (await res.json()).answers;
    const error = new Error(`decisions ${res.status}: ${(await res.text()).slice(0, 300)}`);
    if (attempt >= 5 || !(res.status === 429 || res.status >= 500)) throw error;
    // "a:-:unavailable" → block a and go again now, unless that would block everything
    const failed = ((api.failedHeader && res.headers.get(api.failedHeader)) || "").split(",").map((a) => a.split(":")[0]).filter(Boolean);
    const fresh = res.status === 502 && attempt <= 2 ? failed.filter((p) => !blocked.has(p)) : [];
    if (fresh.length) fresh.forEach((p) => blocked.add(p));
    else {
      blocked.clear();
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
}
