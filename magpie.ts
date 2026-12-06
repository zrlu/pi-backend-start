import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { spawnSync } from 'node:child_process';
import { getRoute, formatRoute } from './magpie-route';
const GATEWAY_URL = (process.env.MAGPIE_GATEWAY_URL ?? 'http://127.0.0.1:23425').replace(/\/+$/, '');
const MAGPIE_BIN = process.env.MAGPIE_BIN ?? 'C:\\Portable\\magpie\\magpie.exe';
type Health = { up: boolean; version?: string; models?: number };
async function probe(timeoutMs = 1500): Promise<Health> {
  try {
    const res = await fetch(`${GATEWAY_URL}/`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { up: false };
    const body: any = await res.json().catch(() => ({}));
    // The gateway root reports its API list; the docker gateway's /health does not exist here.
    if (body?.name === "magpie" || Array.isArray(body?.apis)) {
      return { up: true, version: body.version, models: body.models };
    }
    return { up: true };
  } catch {
    return { up: false };
  }
}


export function registerMagpieCommand(pi: ExtensionAPI, backendHandler: (args: string, ctx: any) => Promise<void>) {
  pi.registerCommand?.("magpie", {
    description: "Magpie gateway: show status, quota and actual failover (status|start|stop|restart|quota|route [session])",
    getArgumentCompletions: (prefix: string) => {
      const head = prefix.trim().toLowerCase();
      return ["status", "start", "stop", "restart", "quota", "route"]
        .filter(value => value.startsWith(head))
        .map(value => ({ label: value, value }));
    },
    handler: async (args: string, c: any) => {
      const action = (args.trim().split(/\s+/)[0] ?? "status").toLowerCase();
      const tell = (message: string, level = "info") => {
        if (c.hasUI) c.ui.notify(message, level);
        else console.log(message);
      };

      if (action === 'route') {
        const session = args.trim().split(/\s+/)[1] ?? c.sessionManager?.getSessionId();
        try { tell(formatRoute(await getRoute(GATEWAY_URL, session)).join('\n')); }
        catch { tell('Could not read Magpie routing history. Check /magpie status.', 'warning'); }
        return;
      }

      if (["start", "stop", "restart"].includes(action)) {
        await backendHandler(`${action} magpie`, c);
        return;
      }

      if (action === "quota") {
        const result = spawnSync(MAGPIE_BIN, ["quota"], { encoding: "utf-8", windowsHide: true });
        const text = (result.stdout || result.stderr || "").trim();
        tell(text || "No quota information available.", result.status === 0 ? "info" : "warning");
        return;
      }

      const health = await probe(2000);
      if (!health.up) {
        tell(`magpie gateway: DOWN (${GATEWAY_URL}). Run /magpie start.`, "warning");
        return;
      }
      const lines = [`magpie gateway: UP ${health.version ? `v${health.version}` : ""} · ${health.models ?? "?"} models · ${GATEWAY_URL}`];
      const quota = spawnSync(MAGPIE_BIN, ["quota"], { encoding: "utf-8", windowsHide: true });
      const quotaText = (quota.stdout || "").trim();
      if (quotaText) lines.push("", ...quotaText.split(/\r?\n/).filter(Boolean));
      try {
        const route = await getRoute(GATEWAY_URL, c.sessionManager?.getSessionId());
        if (route) lines.push('', ...formatRoute(route));
      } catch { /* Health and quota remain usable when routing history is unavailable. */ }
      tell(lines.join("\n"));
    },
  });
}
