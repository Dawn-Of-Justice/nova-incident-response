import { test } from "node:test";
import assert from "node:assert/strict";
import { isResponder, loadConfig } from "../src/config.ts";

const base = {
  GRAFANA_WEBHOOK_SECRET: "s",
  DISCORD_APPLICATION_ID: "app",
  DISCORD_BOT_TOKEN: "t",
  DISCORD_GUILD_ID: "g",
  DISCORD_INCIDENT_CHANNEL_ID: "c",
  DISCORD_VOICE_CHANNEL_ID: "v",
};

test("the on-call role decides who Earshot listens to", () => {
  const cfg = { oncallRoleId: "role-oncall", allowedUserIds: [] };
  assert.equal(isResponder(cfg, "u1", ["role-oncall", "role-other"]), true);
  assert.equal(isResponder(cfg, "u2", ["role-other"]), false);
  assert.equal(isResponder(cfg, "u3", []), false);
});

test("people listed by id are allowed too, with or without the role", () => {
  assert.equal(isResponder({ oncallRoleId: "r", allowedUserIds: ["u9"] }, "u9", []), true);
  assert.equal(isResponder({ oncallRoleId: null, allowedUserIds: ["u9"] }, "u8", ["r"]), false);
});

test("config: the role alone is enough; the id list is optional", () => {
  const cfg = loadConfig({ ...base, DISCORD_ONCALL_ROLE_ID: "123" } as NodeJS.ProcessEnv);
  assert.equal(cfg.discord!.oncallRoleId, "123");
  assert.deepEqual(cfg.discord!.allowedUserIds, []);
});

test("config: voice exchanges go to the voice channel's own chat unless a log channel is set", () => {
  const plain = loadConfig({ ...base, DISCORD_ONCALL_ROLE_ID: "r" } as NodeJS.ProcessEnv).discord!;
  assert.equal(plain.voiceLogChannelId, "v");
  const separate = loadConfig({ ...base, DISCORD_ONCALL_ROLE_ID: "r", DISCORD_VOICE_LOG_CHANNEL_ID: "log" } as NodeJS.ProcessEnv).discord!;
  assert.equal(separate.voiceLogChannelId, "log");
});

test("config: Discord without anyone on call is refused, not silently deaf", () => {
  assert.throws(() => loadConfig(base as NodeJS.ProcessEnv), /DISCORD_ONCALL_ROLE_ID/);
});

test("config: no Discord settings at all means Discord is off", () => {
  assert.equal(loadConfig({ GRAFANA_WEBHOOK_SECRET: "s" } as NodeJS.ProcessEnv).discord, null);
});
