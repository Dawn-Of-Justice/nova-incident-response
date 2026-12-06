// Read-only Prometheus HTTP API client (contract section 4).
// Values arrive as strings and may be "NaN" (for example a latency quantile with no requests);
// those points are dropped.

export interface Point {
  /** Unix seconds */
  t: number;
  v: number;
}

export class PrometheusError extends Error {}

export interface PrometheusClient {
  queryRange(query: string, startS: number, endS: number, stepS: number): Promise<Point[]>;
}

export function createPrometheusClient(baseUrl: string, timeoutMs = 5000): PrometheusClient {
  return {
    async queryRange(query, startS, endS, stepS) {
      const url = new URL("/api/v1/query_range", baseUrl);
      url.searchParams.set("query", query);
      url.searchParams.set("start", String(startS));
      url.searchParams.set("end", String(endS));
      url.searchParams.set("step", `${stepS}s`);

      let res: Response;
      try {
        res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        throw new PrometheusError(`cannot reach Prometheus at ${baseUrl} (${err instanceof Error ? err.message : err})`);
      }
      const body = (await res.json().catch(() => null)) as {
        status?: string;
        error?: string;
        errorType?: string;
        data?: { resultType?: string; result?: { values?: [number, string][] }[] };
      } | null;
      if (!res.ok || body?.status !== "success") {
        throw new PrometheusError(body?.error ? `${body.errorType ?? "error"}: ${body.error}` : `HTTP ${res.status}`);
      }
      if (body.data?.resultType !== "matrix") {
        throw new PrometheusError(`expected a matrix, got ${body.data?.resultType ?? "nothing"}`);
      }

      // Our queries aggregate to one series. If one ever returns several, add them up per
      // timestamp rather than silently picking one.
      const sum = new Map<number, number>();
      for (const series of body.data.result ?? []) {
        for (const [t, raw] of series.values ?? []) {
          const v = Number(raw);
          if (Number.isFinite(v)) sum.set(t, (sum.get(t) ?? 0) + v);
        }
      }
      return [...sum].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v }));
    },
  };
}
