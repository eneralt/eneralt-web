/**
 * Eneralt · eneralt.mx
 * Sitio estático + catálogo sincronizado con Mercado Libre.
 *
 * - /products.json  → catálogo vivo (desde KV). Si aún no hay, usa public/products.json.
 * - Cron cada 10 min → lee tus publicaciones activas en Mercado Libre y actualiza el catálogo.
 * - /ml/conectar?key=SETUP_KEY   → autoriza tu cuenta de Mercado Libre (una sola vez).
 * - /ml/callback                 → regreso de Mercado Libre (no se usa a mano).
 * - /ml/actualizar?key=SETUP_KEY → fuerza una actualización inmediata.
 * - /ml/estado?key=SETUP_KEY     → muestra el estado de la sincronización.
 *
 * Secrets requeridos en Cloudflare: ML_CLIENT_ID, ML_CLIENT_SECRET, SETUP_KEY.
 */
import BASE from './catalogo-base.json';

const API = 'https://api.mercadolibre.com';
const AUTH = 'https://auth.mercadolibre.com.mx/authorization';
const K_TOKENS = 'ml:tokens';
const K_CATALOG = 'catalogo';
const K_STATUS = 'ml:estado';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p === '/products.json') return catalogResponse(request, env);
    if (p === '/ml/conectar') return connect(url, env);
    if (p === '/ml/callback') return callback(url, env);
    if (p === '/ml/actualizar') {
      if (!authorized(url, env)) return text('No autorizado', 401);
      const r = await sync(env);
      return json(r, r.ok ? 200 : 500);
    }
    if (p === '/ml/estado') {
      if (!authorized(url, env)) return text('No autorizado', 401);
      const [st, tk] = await Promise.all([env.ML_KV.get(K_STATUS, 'json'), env.ML_KV.get(K_TOKENS, 'json')]);
      return json({ conectado: !!tk, vendedor: tk?.user_id ?? null, ultimaSincronizacion: st });
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(sync(env));
  },
};

/* ---------- catálogo ---------- */

async function catalogResponse(request, env) {
  const live = await env.ML_KV.get(K_CATALOG);
  if (live) {
    return new Response(live, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
        'x-catalogo': 'mercadolibre',
      },
    });
  }
  return env.ASSETS.fetch(request); // respaldo: catálogo estático del repo
}

async function sync(env) {
  const started = new Date().toISOString();
  try {
    const token = await getAccessToken(env);
    if (!token) throw new Error('Mercado Libre no está conectado. Abre /ml/conectar?key=...');
    const { access_token, user_id } = token;

    // 1) IDs de publicaciones activas
    const ids = [];
    for (let offset = 0; offset < 1000; offset += 50) {
      const r = await ml(`/users/${user_id}/items/search?status=active&limit=50&offset=${offset}`, access_token);
      ids.push(...(r.results || []));
      if (!r.paging || offset + 50 >= r.paging.total) break;
    }

    // 2) Detalle en lotes de 20
    const items = [];
    const attrs = 'id,title,price,permalink,pictures,secure_thumbnail,status,user_product_id,seller_custom_field,attributes,available_quantity';
    for (let i = 0; i < ids.length; i += 20) {
      const r = await ml(`/items?ids=${ids.slice(i, i + 20).join(',')}&attributes=${attrs}`, access_token);
      for (const x of r) if (x.code === 200 && x.body) items.push(x.body);
    }

    // 3) Armar catálogo con el mismo formato que ya usa el sitio
    const productos = [];
    for (const it of items) {
      if (it.status !== 'active' || !(it.price > 0)) continue;
      const base = BASE[it.user_product_id] || BASE[it.id] || null;
      const desc = base?.descripcion || (await description(it.id, access_token));
      const sku = (it.attributes || []).find((a) => a.id === 'SELLER_SKU')?.value_name || it.seller_custom_field || '';
      const pic = it.pictures?.[0]?.secure_url || it.secure_thumbnail || '';
      productos.push({
        titulo: it.title,
        codigo: sku,
        categoria: base?.categoria || classify(it.title),
        precio: it.price,
        url: base?.url || it.permalink,
        imagen: pic || base?.imagen || '',
        descripcion: desc,
      });
    }

    if (!productos.length) throw new Error('Mercado Libre no devolvió productos activos; se conserva el catálogo anterior.');

    const catalogo = {
      actualizado: new Date().toISOString(),
      fuente: 'Mercado Libre · ENERALT-MOVILIDAD SUSTENTABLE (sincronizado automáticamente)',
      total: productos.length,
      productos,
    };
    await env.ML_KV.put(K_CATALOG, JSON.stringify(catalogo));
    const st = { ok: true, inicio: started, fin: new Date().toISOString(), productos: productos.length };
    await env.ML_KV.put(K_STATUS, JSON.stringify(st));
    return st;
  } catch (e) {
    const st = { ok: false, inicio: started, error: String(e.message || e) };
    await env.ML_KV.put(K_STATUS, JSON.stringify(st));
    console.error('sync', st.error);
    return st;
  }
}

async function description(id, token) {
  try {
    const d = await ml(`/items/${id}/description`, token);
    const t = (d.plain_text || '').replace(/\s+/g, ' ').trim();
    return t.length > 260 ? t.slice(0, 257).trimEnd() + '…' : t;
  } catch {
    return '';
  }
}

/** Categoría para productos nuevos que no estaban en el catálogo original. */
function classify(title) {
  const t = title.toLowerCase();
  const gn = /gas natural|\bgnc\b|\bgnv\b|\bcng\b|ngv/.test(t);
  const lp = /gas lp|\bglp\b|\blpg\b|toroidal|multiv[aá]lvula/.test(t);
  if (gn && lp) return 'ambos';
  if (gn) return 'gnc';
  if (lp) return 'glp';
  if (/el[eé]ctric|bici|scooter|moto|litio|\bev\b/.test(t)) return 'ev';
  if (/reductor|inyector|riel|ecu|sensor|conversi[oó]n/.test(t)) return 'ambos';
  return 'otros';
}

/* ---------- Mercado Libre OAuth ---------- */

async function ml(path, token) {
  const r = await fetch(API + path, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  if (!r.ok) throw new Error(`Mercado Libre ${r.status} en ${path.split('?')[0]}`);
  return r.json();
}

async function tokenRequest(env, params) {
  const r = await fetch(`${API}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ client_id: env.ML_CLIENT_ID, client_secret: env.ML_CLIENT_SECRET, ...params }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`No se pudo obtener el acceso de Mercado Libre (${r.status} ${j.error || ''})`);
  const t = {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    user_id: j.user_id,
    expires_at: Date.now() + (j.expires_in || 21600) * 1000,
  };
  await env.ML_KV.put(K_TOKENS, JSON.stringify(t));
  return t;
}

async function getAccessToken(env) {
  const t = await env.ML_KV.get(K_TOKENS, 'json');
  if (!t) return null;
  if (t.expires_at - Date.now() > 5 * 60 * 1000) return t;
  return tokenRequest(env, { grant_type: 'refresh_token', refresh_token: t.refresh_token });
}

async function connect(url, env) {
  if (!authorized(url, env)) return text('No autorizado', 401);
  const state = crypto.randomUUID();
  const redirect = `${url.origin}/ml/callback`;
  await env.ML_KV.put(`ml:state:${state}`, redirect, { expirationTtl: 600 });
  const a = new URL(AUTH);
  a.search = new URLSearchParams({ response_type: 'code', client_id: env.ML_CLIENT_ID, redirect_uri: redirect, state });
  return Response.redirect(a.toString(), 302);
}

async function callback(url, env) {
  const state = url.searchParams.get('state') || '';
  const code = url.searchParams.get('code') || '';
  const redirect = state && (await env.ML_KV.get(`ml:state:${state}`));
  if (!redirect || !code) return page('Enlace vencido o inválido. Vuelve a abrir /ml/conectar.', 400);
  await env.ML_KV.delete(`ml:state:${state}`);
  try {
    await tokenRequest(env, { grant_type: 'authorization_code', code, redirect_uri: redirect });
  } catch (e) {
    return page(String(e.message || e), 500);
  }
  const r = await sync(env);
  return page(
    r.ok
      ? `✅ Mercado Libre conectado. Se cargaron ${r.productos} productos. A partir de ahora el catálogo se actualiza solo cada 10 minutos.`
      : `Mercado Libre quedó conectado, pero la primera actualización falló: ${r.error}`,
    r.ok ? 200 : 500,
  );
}

/* ---------- utilidades ---------- */

function authorized(url, env) {
  const k = url.searchParams.get('key') || '';
  const s = env.SETUP_KEY || '';
  if (!s || k.length !== s.length) return false;
  let d = 0;
  for (let i = 0; i < s.length; i++) d |= k.charCodeAt(i) ^ s.charCodeAt(i);
  return d === 0;
}

const json = (o, status = 200) =>
  new Response(JSON.stringify(o, null, 1), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const text = (t, status = 200) => new Response(t, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
const page = (msg, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Eneralt · Mercado Libre</title><body style="font-family:system-ui;max-width:560px;margin:15vh auto;padding:0 20px;line-height:1.5"><h1 style="color:#0f3b2b">Eneralt × Mercado Libre</h1><p>${msg.replace(/</g, '&lt;')}</p><p><a href="/">Ir a eneralt.mx</a></p>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );
