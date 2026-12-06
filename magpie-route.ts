export async function getRoute(base: string, session: string | undefined) {
  if (!session) return undefined;
  const response = await fetch(`${base}/v1/magpie/route?session=${encodeURIComponent(session)}`, {
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) return undefined;
  const body: any = await response.json();
  return body.route ?? undefined;
}

export function formatRoute(route: any): string[] {
  if (!route) return ['No routing record for this session yet.'];
  const lines = [`Last route: ${route.asked ?? route.group ?? '?'} → ${route.model ?? '?'}${route.status ? ` · HTTP ${route.status}` : ''}`];
  for (const attempt of route.tries ?? []) {
    lines.push(`  ${attempt.model ?? '?'}: ${attempt.status ?? (attempt.done ? 'done' : 'running')}${attempt.fail ? ` (${attempt.fail})` : ''}`);
  }
  if (route.error) lines.push(String(route.error));
  if (route.status === 429) lines.push('All eligible attempts failed or are cooling down. Account credits do not establish per-model availability; only configured group members are eligible.');
  return lines;
}
