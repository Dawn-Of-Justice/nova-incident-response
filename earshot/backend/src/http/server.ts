// Earshot's HTTP server. For now: the Grafana webhook and a health check.
//
// The webhook stores the incident before answering (a fast local write), answers 2xx, and
// hands anything slow (the briefing) to `onIntake`, which runs after the response is sent.
// The contract gives us 5 seconds to answer (section 6).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Config } from "../config.ts";
import { PayloadError, parseGrafanaPayload } from "../intake/grafana.ts";
import { applyPayload, type IntakeResult } from "../intake/intake.ts";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature } from "../intake/signature.ts";
import type { IncidentStore } from "../intake/store.ts";

const MAX_BODY_BYTES = 1024 * 1024;

export interface ServerDeps {
  config: Pick<Config, "grafana">;
  store: IncidentStore;
  onIntake?: (result: IntakeResult) => void | Promise<void>;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  now?: () => Date;
}

class TooLarge extends Error {}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
      req.resume(); // discard the body so the client can read our answer
      reject(new TooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      if (tooLarge) return; // keep draining, stop keeping
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(new TooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function createEarshotServer(deps: ServerDeps): Server {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());

  async function handleGrafana(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw: Buffer;
    try {
      raw = await readRawBody(req);
    } catch (err) {
      if (err instanceof TooLarge) {
        // Read and discard the rest first: answering mid-upload can reset the client's connection.
        await new Promise<void>((resolve) => {
          if (req.readableEnded) return resolve();
          const timer = setTimeout(resolve, 5000);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          req.on("end", done);
          req.on("close", done);
          req.resume();
        });
        return send(res, 413, { error: "body too large" });
      }
      throw err;
    }

    const receivedAt = now();
    const check = verifySignature({
      rawBody: raw,
      signature: header(req, SIGNATURE_HEADER),
      timestamp: header(req, TIMESTAMP_HEADER),
      secret: deps.config.grafana.secret,
      mode: deps.config.grafana.signatureMode,
      maxSkewSeconds: deps.config.grafana.maxSkewSeconds,
      nowMs: receivedAt.getTime(),
    });
    if (!check.ok) {
      log("webhook rejected", { reason: check.reason });
      return send(res, 401, { error: "signature check failed", reason: check.reason });
    }

    let result: IntakeResult;
    try {
      result = applyPayload(deps.store, parseGrafanaPayload(JSON.parse(raw.toString("utf8"))), receivedAt);
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof PayloadError) {
        log("webhook bad payload", { error: err.message });
        return send(res, 400, { error: err.message });
      }
      throw err;
    }

    if (result.action === "ignored") {
      log("webhook ignored", { reason: result.reason });
      send(res, 200, { action: "ignored", reason: result.reason });
    } else {
      log(`incident ${result.action}`, {
        id: result.incident.id,
        service: result.incident.service,
        alertname: result.incident.alertname,
      });
      send(res, 202, { action: result.action, incidentId: result.incident.id });
    }
    // Slow work runs after the answer has gone out. A failure there must never take the
    // webhook down with it.
    const onIntake = deps.onIntake;
    if (onIntake) {
      setImmediate(() => {
        const failed = (err: unknown) =>
          log("intake handler failed", { error: err instanceof Error ? err.stack : String(err) });
        try {
          Promise.resolve(onIntake(result)).catch(failed);
        } catch (err) {
          failed(err);
        }
      });
    }
  }

  return createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const route =
      path === "/hooks/grafana" && req.method === "POST"
        ? handleGrafana(req, res)
        : path === "/healthz" && req.method === "GET"
          ? Promise.resolve(send(res, 200, { ok: true }))
          : Promise.resolve(send(res, 404, { error: "not found" }));
    route.catch((err: unknown) => {
      log("request failed", { error: err instanceof Error ? err.stack : String(err) });
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    });
  });
}
