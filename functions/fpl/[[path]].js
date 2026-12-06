// Cloudflare Pages Function: live proxy for importing a manager's own team.
// Everything else the app needs is published as static files (build-data.ps1), so this only
// passes through the three per-team FPL endpoints, which can't be pre-built.
// The FPL API doesn't allow requests straight from a browser, hence the proxy.

const ALLOWED = [
  /^entry\/\d{1,10}\/$/,
  /^entry\/\d{1,10}\/history\/$/,
  /^entry\/\d{1,10}\/event\/\d{1,2}\/picks\/$/,
];
const CACHE_SECONDS = 120;

const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
});

export async function onRequestGet({ request, params, waitUntil }) {
  let path = Array.isArray(params.path) ? params.path.join('/') : String(params.path || '');
  if (!path.endsWith('/')) path += '/';
  if (!ALLOWED.some(re => re.test(path))) return json({ error: 'Endpoint not allowed' }, 400);

  // Shared edge cache, keyed on the FPL path only (query strings are ignored)
  const cache = caches.default;
  const key = new Request(new URL('/fpl/' + path, request.url).toString(), { method: 'GET' });
  const hit = await cache.match(key);
  if (hit) return hit;

  let up;
  try {
    up = await fetch('https://fantasy.premierleague.com/api/' + path, {
      headers: { 'user-agent': 'Mozilla/5.0 (FPL Predictor)', accept: 'application/json' },
    });
  } catch {
    return json({ error: 'Couldn\'t reach the FPL website. Try again in a minute.' }, 502);
  }
  if (up.status === 404) return json({ error: 'Not found on the FPL API (check the team ID).' }, 404);
  if (!up.ok) {
    return json({ error: `FPL API error (${up.status}). The game may be updating - try again in a few minutes.` }, 502);
  }
  const body = await up.text();
  const res = new Response(body, {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': `public, max-age=${CACHE_SECONDS}` },
  });
  waitUntil(cache.put(key, res.clone()));
  return res;
}

export function onRequest() {
  return json({ error: 'Method not allowed' }, 405, { allow: 'GET' });
}
