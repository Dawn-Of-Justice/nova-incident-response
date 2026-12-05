// Seeds the demo Discord server with a little history so it reads like a working team's
// server, not a fresh test one. Everything is posted by the Earshot bot as clearly system-made
// notices; nothing pretends to be a person.
//
//   npm run seed-discord            # posts into #welcome, #announcements, #deploys, #oncall-handoff
//
// Channels are found by name in DISCORD_GUILD_ID. Content follows the corpus plan in
// docs/person-a-world.md (runbook rb-checkout-timeouts v3 current since 2026-10-20). Keep it in
// step with Person A's deploy history once the world serves GET /deploys.

const token = process.env.DISCORD_BOT_TOKEN;
const guild = process.env.DISCORD_GUILD_ID;
if (!token || !guild) {
  console.error("Missing DISCORD_BOT_TOKEN or DISCORD_GUILD_ID in .env");
  process.exit(2);
}

async function api(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`https://discord.com/api/v10${path}`, {
    ...init,
    headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

const channels = (await api(`/guilds/${guild}/channels`)) as { id: string; name: string; type: number }[];
const byName = (name: string) => channels.find((c) => c.name === name && c.type === 0)?.id;

const INDIGO = 0x1e1b4b;
const CORAL = 0xff6b4a;
const GREEN = 0x3b6d11;
const GREY = 0x5f5e5a;

const POSTS: { channel: string; embeds: object[] }[] = [
  {
    channel: "welcome",
    embeds: [
      {
        title: "Welcome to TinkerCart engineering",
        description:
          "Groceries, delivered. This is where the team that keeps checkout, orders and payments running talks, deploys and handles incidents.",
        color: INDIGO,
        fields: [
          {
            name: "Where things are",
            value:
              "• **#incidents**: live incidents. Earshot posts a cited briefing the moment a page fires.\n• **#alerts**: every raw alert from Grafana, noisy by design.\n• **#deploys**: what shipped, when, by whom.\n• **#oncall-handoff**: shift handovers.\n• **#checkout**, **#order-pipeline**, **#payments**: team channels.",
          },
          {
            name: "When you're paged",
            value:
              "1. Read Earshot's briefing in #incidents: what is happening, whether we've seen it before, the first check.\n2. Join the **incident-bridge** voice channel. Earshot joins too.\n3. Say \"Earshot, ...\" to ask anything: what changed, what the runbook says, when it started.\n4. Talk over it to cut it off. Everything it says is posted in #incidents with sources.",
          },
          {
            name: "Who is on call",
            value: "Anyone with the **On-call Engineer** role. Earshot listens to and answers only them.",
          },
        ],
        footer: { text: "Earshot · TinkerCart incident assistant" },
      },
    ],
  },
  {
    channel: "announcements",
    embeds: [
      {
        title: "Runbook updated: checkout timeouts (v3 is now current)",
        description:
          "**rb-checkout-timeouts v3** took effect on 20 Oct 2026 and replaces v2.\n\n**What changed:** check order queue depth and payments latency *before* restarting the order workers. During a payments slowdown, a restart made the backlog worse.\n\nv2 (\"restart the workers first\") is kept for reference and marked superseded. Earshot will never suggest a superseded step.",
        color: CORAL,
        footer: { text: "Earshot · runbook change notice" },
      },
    ],
  },
  {
    channel: "deploys",
    embeds: [
      { title: "Deployed · order-workers v18", description: "Retry jitter on payment calls. Rolled out to all workers.", color: GREEN, fields: [{ name: "When", value: "28 Nov 2026, 11:20 IST", inline: true }, { name: "By", value: "priya", inline: true }], footer: { text: "release log" } },
      { title: "Deployed · payments-gateway client v7", description: "Timeout raised from 3 s to 5 s; adds latency metric labels.", color: GREEN, fields: [{ name: "When", value: "2 Dec 2026, 16:05 IST", inline: true }, { name: "By", value: "arjun", inline: true }], footer: { text: "release log" } },
      { title: "Deployed · checkout-api v41", description: "Order confirmation copy; no API changes.", color: GREEN, fields: [{ name: "When", value: "4 Dec 2026, 14:40 IST", inline: true }, { name: "By", value: "arjun", inline: true }], footer: { text: "release log" } },
    ],
  },
  {
    channel: "oncall-handoff",
    embeds: [
      {
        title: "Handoff · shift ending 5 Dec 2026, 09:00 IST",
        color: GREY,
        fields: [
          { name: "Open incidents", value: "None." },
          { name: "Watch", value: "payments-gateway p95 was elevated (around 2 s) for 20 minutes overnight and recovered on its own. No page." },
          { name: "Changed", value: "checkout-api v41 went out yesterday afternoon. Runbook rb-checkout-timeouts v3 is current." },
          { name: "Next on call", value: "On-call Engineer rotation" },
        ],
        footer: { text: "Earshot · handoff summary" },
      },
    ],
  },
];

for (const post of POSTS) {
  const id = byName(post.channel);
  if (!id) {
    console.log(`skip #${post.channel}: not found`);
    continue;
  }
  for (const embed of post.embeds) {
    await api(`/channels/${id}/messages`, { method: "POST", body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }) });
  }
  console.log(`#${post.channel}: ${post.embeds.length} posted`);
}
