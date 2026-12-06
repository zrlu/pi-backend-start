// hub.ts: engine-hub client for pi-backend-start.
// The hub is a small service on the GPU host that catalogs the deployed
// inference backends (any framework), reports which are live, and can start/
// stop/switch them. Both machines load this same plugin; it points at the hub
// via env GPU_ENGINE_HUB or hub.json next to it (default http://127.0.0.1:8097).
// Handshake = GET /backends; only then do the hub's models/context appear.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type HubModel = {
  id: string;
  name?: string;
  contextWindow?: number;
  input?: string[];
  reasoning?: boolean;
};
export type HubBackend = {
  key: string;
  alias: string;
  unit?: string;
  port: number;
  apiKey?: string;
  model: HubModel;
  active?: boolean;
  live?: { up?: boolean; served_id?: string; occupied_by?: string; error?: string; started_at_ms?: number };
};

export function hubConfig(): { url: string; token: string } | undefined {
  const url = process.env.GPU_ENGINE_HUB;
  const token = process.env.GPU_ENGINE_HUB_TOKEN ?? "";
  if (url) return { url: url.replace(/\/$/, ""), token };
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    const f = join(dir, "hub.json");
    if (existsSync(f)) {
      const j = JSON.parse(readFileSync(f, "utf8"));
      if (j.url) return { url: String(j.url).replace(/\/$/, ""), token: String(j.token ?? "") };
    }
  } catch { /* no hub.json: fall back to the default */ }
  return { url: "http://127.0.0.1:8097", token };
}

export function hubProviderName(b: HubBackend): string {
  return "hub-" + b.alias.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase();
}

export function isHubProvider(provider: string | undefined): boolean {
  return !!provider && provider.startsWith("hub-");
}

export function hubModelId(b: HubBackend): string {
  return (b.live?.up && b.live.served_id) || b.model.id;
}

function hubBaseUrl(cfg: { url: string }, b: HubBackend): string {
  // Every hub backend lives on the hub's machine.
  return `http://${new URL(cfg.url).hostname}:${b.port}/v1`;
}

function fmtElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}

export class Hub {
  cfg = hubConfig();
  backends: HubBackend[] = [];
  private switchPromise: Promise<HubBackend | undefined> | undefined;

  get enabled(): boolean { return !!this.cfg; }

  private headers(): Record<string, string> {
    return this.cfg?.token ? { "X-Hub-Token": this.cfg.token } : {};
  }

  async refresh(signal?: AbortSignal): Promise<HubBackend[]> {
    if (!this.cfg) return this.backends;
    try {
      const r = await fetch(this.cfg.url + "/backends", { headers: this.headers(), signal: signal ?? AbortSignal.timeout(4000) });
      if (!r.ok) throw new Error(`hub ${r.status}`);
      this.backends = ((await r.json()) as { backends?: HubBackend[] }).backends ?? [];
    } catch { /* keep the last known catalog */ }
    return this.backends;
  }

  backendFor(model: { provider?: string; id?: string } | undefined): HubBackend | undefined {
    if (!isHubProvider(model?.provider)) return undefined;
    return this.backends.find((b) => hubProviderName(b) === model!.provider && hubModelId(b) === model!.id)
      ?? this.backends.find((b) => hubProviderName(b) === model!.provider);
  }

  findByAlias(alias: string): HubBackend | undefined {
    return this.backends.find((b) => b.alias === alias || b.key === alias || b.key.split("/").pop() === alias);
  }

  register(pi: ExtensionAPI, b: HubBackend) {
    if (!this.cfg) return;
    const m = b.model;
    pi.registerProvider(hubProviderName(b), {
      name: `Hub: ${b.alias}`,
      baseUrl: hubBaseUrl(this.cfg, b),
      apiKey: b.apiKey || "local",
      api: "openai-completions",
      models: [{
        id: hubModelId(b),
        name: m.name || m.id,
        reasoning: m.reasoning ?? true,
        input: (m.input as ("text" | "image")[]) || ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: m.contextWindow || 131072,
        maxTokens: 16384,
      }],
    });
  }

  registerAll(pi: ExtensionAPI) {
    for (const b of this.backends) this.register(pi, b);
  }

  // Remote start/switch: ask the hub to bring this backend up. With `release`,
  // a local GPU backend of ours is stopped first so the remote engine gets VRAM.
  // Reports the process (status line + notifications). One switch at a time.
  ensureReady(pi: ExtensionAPI, b: HubBackend, ctx: ExtensionContext, release?: () => Promise<void>): Promise<HubBackend | undefined> {
    if (this.switchPromise) return this.switchPromise;
    if (!this.cfg) return Promise.resolve(undefined);
    const cfg = this.cfg;
    this.switchPromise = (async () => {
      const t0 = Date.now();
      const tell = (msg: string, kind: "info" | "warning" | "error" = "info") => {
        if (ctx.hasUI) ctx.ui.notify(msg, kind); else console.log(msg);
      };
      if (release) {
        tell(`Hub: releasing local GPU backend before remote start of ${b.alias}...`);
        try { await release(); } catch (e) { tell(`Hub: local release failed: ${e}`, "warning"); }
      }
      tell(`Hub: starting ${b.alias} on :${b.port} (unit ${b.unit ?? "?"}) ...`);
      if (ctx.hasUI) ctx.ui.setStatus("backend", `starting ${b.alias}`);
      try {
        const r = await fetch(cfg.url + "/switch", {
          method: "POST",
          headers: { ...this.headers(), "Content-Type": "application/json" },
          body: JSON.stringify({ alias: b.alias }),
          signal: ctx.signal,
        });
        const j = (await r.json()) as { ok?: boolean; error?: string };
        if (!j.ok) { tell(`Hub: switch rejected: ${j.error}`, "error"); return undefined; }
      } catch (e) {
        tell(`Hub: switch request failed: ${e}`, "error");
        return undefined;
      }
      const deadline = Date.now() + 10 * 60_000;
      let lastReport = 0;
      while (Date.now() < deadline) {
        await new Promise((res) => setTimeout(res, 4000));
        await this.refresh(ctx.signal);
        const now = this.findByAlias(b.alias);
        if (now?.live?.up) {
          this.register(pi, now);
          tell(`Hub: ready: ${now.alias} :${now.port} (${fmtElapsed(Date.now() - t0)})`);
          if (ctx.hasUI) ctx.ui.setStatus("backend", undefined);
          return now;
        }
        const el = Date.now() - t0;
        if (el - lastReport >= 15000) {
          lastReport = el;
          const note = now?.live?.occupied_by ? `port held by ${now.live.occupied_by}` : "loading";
          tell(`Hub: ${b.alias} still ${note} (${fmtElapsed(el)})`);
          if (ctx.hasUI) ctx.ui.setStatus("backend", `${b.alias} loading ${fmtElapsed(el)}`);
        }
      }
      tell(`Hub: ${b.alias} did not become ready within 10 min`, "error");
      if (ctx.hasUI) ctx.ui.setStatus("backend", undefined);
      return undefined;
    })().finally(() => { this.switchPromise = undefined; });
    return this.switchPromise;
  }

  // Remote stop: ask the hub to stop the unit behind this backend.
  async stop(b: HubBackend, ctx: ExtensionContext): Promise<boolean> {
    if (!this.cfg) return false;
    try {
      const r = await fetch(this.cfg.url + "/stop", {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ alias: b.alias }),
        signal: ctx.signal,
      });
      const j = (await r.json()) as { ok?: boolean; error?: string };
      if (!j.ok) {
        if (ctx.hasUI) ctx.ui.notify(`Hub: stop rejected: ${j.error}`, "error");
        return false;
      }
      if (ctx.hasUI) ctx.ui.notify(`Hub: stopped ${b.alias}`);
      return true;
    } catch (e) {
      if (ctx.hasUI) ctx.ui.notify(`Hub: stop failed: ${e}`, "error");
      return false;
    }
  }

  // Light + start time for the footer when the current model is a hub model.
  async lightFor(_pi: ExtensionAPI, ctx: ExtensionContext): Promise<{ light: string; startedAt?: number } | undefined> {
    await this.refresh();
    const b = this.backendFor(ctx.model);
    if (!b) return undefined;
    const light = b.live?.up ? "\u{1F7E2}" : this.switchPromise ? "\u{1F7E1}" : "\u26AB";
    return { light, startedAt: b.live?.up ? b.live.started_at_ms : undefined };
  }
}