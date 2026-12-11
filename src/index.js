// BreakPOS Worker · v2
// Cambios respecto a la versión anterior:
//  - Autenticación opcional con Cloudflare Access (se activa con ACCESS_TEAM_DOMAIN + ACCESS_AUD).
//  - CORS ya no es "*": solo orígenes en ALLOWED_ORIGIN (el frontend va en el mismo Worker).
//  - Nuevo GET /api/changes (el sync-client lo llamaba y no existía). Apagado por defecto: ENABLE_CHANGES="1".
//  - /api/sync: cada registro se guarda en una transacción (db.batch), no más ventas a medias.
//  - Ventas: detalles sin colisión de IDs, pagos derivados del método de pago, NCF único
//    y avance de secuencias_ncf en el servidor.
//  - Colecciones que antes daban "no soportada" se guardan en pos_records.
//  - empresa_id siempre viene del lote, nunca de cada registro; x-user-role ya no se usa.

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

const MAX_ITEMS = 200;
const MAX_JSON_BYTES = 1500000;
const CHANGES_LIMIT = 500;

const GENERIC_COLS = new Set([
  "deliveryOrders",
  "monthly_winners",
  "monthly_product_snapshots",
  "gastos_menores",
  "system_feedback",
  "franquicias",
  "pagos_franquicias",
  "empresas"
]);

const ID_RE = /^[\w.-]{1,64}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function num(v, d = 0) {
  const x = Number(v);
  return Number.isFinite(x) ? x : d;
}

function txt(v) {
  return v === undefined || v === null || v === "" ? null : String(v);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !env.ALLOWED_ORIGIN) return {};
  const allowed = String(env.ALLOWED_ORIGIN).split(",").map((s) => s.trim());
  if (!allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  };
}

// ---------- Autenticación con Cloudflare Access (opcional) ----------
function authConfigured(env) {
  return Boolean(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD);
}

let jwksCache = { at: 0, keys: null };

async function getJwks(env) {
  if (jwksCache.keys && Date.now() - jwksCache.at < 3600000) return jwksCache.keys;
  const res = await fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error("No se pudo leer las llaves de Cloudflare Access");
  const data = await res.json();
  jwksCache = { at: Date.now(), keys: data.keys || [] };
  return jwksCache.keys;
}

function b64urlToBytes(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function verifyAccessJwt(token, env) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const dec = new TextDecoder();
  const header = JSON.parse(dec.decode(b64urlToBytes(parts[0])));
  const payload = JSON.parse(dec.decode(b64urlToBytes(parts[1])));
  if (header.alg !== "RS256") return null;
  const keys = await getJwks(env);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!ok) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) return null;
  if (payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return null;
  if (!payload.exp || payload.exp * 1000 < Date.now()) return null;
  return payload;
}

async function authenticate(request, env) {
  if (!authConfigured(env)) return { ok: true, user: null };
  let token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) {
    const cookie = request.headers.get("Cookie") || "";
    const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
    token = m ? m[1] : null;
  }
  if (!token) return { ok: false };
  try {
    const payload = await verifyAccessJwt(token, env);
    return payload ? { ok: true, user: payload.email || payload.sub || null } : { ok: false };
  } catch (_) {
    return { ok: false };
  }
}

// ---------- Router ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith("/api/")) {
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response("Frontend no encontrado en /public", { status: 404 });
    }

    const cors = corsHeaders(request, env);
    const done = (res) => {
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    };

    if (request.method === "OPTIONS") return done(new Response(null, { status: 204 }));

    try {
      if (!env.DB) {
        return done(json({ ok: false, error: "Falta el binding D1 'DB' en wrangler.toml o Settings -> Bindings" }, 500));
      }

      if (request.method === "GET" && path === "/api/health") {
        return done(json({
          ok: true,
          service: "breakin-pos",
          version: 2,
          auth: authConfigured(env) ? "access" : "DESACTIVADA",
          ts: Date.now()
        }));
      }

      const auth = await authenticate(request, env);
      if (!auth.ok) return done(json({ ok: false, error: "No autorizado" }, 401));

      const empresaParam = url.searchParams.get("empresa_id") || "emp-1";
      if (!ID_RE.test(empresaParam)) return done(json({ ok: false, error: "empresa_id inválido" }, 400));

      if (request.method === "GET" && path === "/api/bootstrap") {
        return done(await handleBootstrap(env.DB, empresaParam));
      }

      // /api/changes se enciende con la variable ENABLE_CHANGES="1" SOLO cuando el frontend nuevo
      // (index.html + sync-client-v2.js corregidos) ya está publicado: el frontend viejo reemplaza
      // sus datos locales con lo que llegue por aquí.
      if (request.method === "GET" && path === "/api/changes" && env.ENABLE_CHANGES === "1") {
        return done(await handleChanges(env.DB, empresaParam, url.searchParams.get("since")));
      }

      if (request.method === "POST" && path === "/api/sync") {
        let body;
        try {
          body = await request.json();
        } catch (_) {
          return done(json({ ok: false, error: "JSON inválido" }, 400));
        }
        const items = Array.isArray(body?.items) ? body.items : [];
        if (items.length > MAX_ITEMS) {
          return done(json({ ok: false, error: `Máximo ${MAX_ITEMS} registros por lote` }, 413));
        }
        const empresaId = ID_RE.test(String(body?.empresa_id || "")) ? body.empresa_id : "emp-1";
        return done(await handleSync(env.DB, body, items, empresaId, auth.user));
      }

      return done(json({ ok: false, error: "Ruta API no encontrada" }, 404));
    } catch (err) {
      return done(json({ ok: false, error: err.message || "Error interno del Worker" }, 500));
    }
  }
};

// ---------- Bootstrap ----------
async function handleBootstrap(db, empresaId) {
  const serverTime = Date.now();
  const [
    empresas, sucursales, cajas, usuarios, almacenes, productos, existencias,
    turnosAbiertos, clientes, valesTienda, secuenciasNcf, cotizaciones
  ] = await Promise.all([
    db.prepare("SELECT * FROM empresas WHERE id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT * FROM sucursales WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT * FROM cajas WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT id, empresa_id, sucursal_default_id, nombre, rol, comision_pct, activo FROM usuarios WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT * FROM almacenes WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT * FROM productos WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare(`
      SELECT e.almacen_id, e.producto_id, e.cantidad, e.updated_at
      FROM existencias e
      JOIN almacenes a ON a.id = e.almacen_id
      WHERE a.empresa_id = ?
    `).bind(empresaId).all(),
    db.prepare("SELECT * FROM turnos_caja WHERE empresa_id = ? AND estado = 'abierto'").bind(empresaId).all(),
    db.prepare("SELECT * FROM clientes WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT * FROM vales_tienda WHERE empresa_id = ?").bind(empresaId).all(),
    db.prepare("SELECT * FROM secuencias_ncf WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT * FROM cotizaciones WHERE empresa_id = ? AND estado = 'abierta' ORDER BY created_at DESC").bind(empresaId).all()
  ]);

  return json({
    ok: true,
    empresa_id: empresaId,
    server_time: serverTime,
    data: {
      empresas: empresas.results || [],
      sucursales: sucursales.results || [],
      cajas: cajas.results || [],
      usuarios: usuarios.results || [],
      almacenes: almacenes.results || [],
      productos: productos.results || [],
      existencias: existencias.results || [],
      turnos_caja: turnosAbiertos.results || [],
      clientes: clientes.results || [],
      vales_tienda: valesTienda.results || [],
      secuencias_ncf: secuenciasNcf.results || [],
      cotizaciones: (cotizaciones.results || []).map(parseCotizacion)
    }
  });
}

function parseCotizacion(c) {
  let items = [];
  try { items = JSON.parse(c.items_json || "[]"); } catch (_) {}
  return { ...c, items };
}

// ---------- Cambios incrementales ----------
async function handleChanges(db, empresaId, sinceRaw) {
  const now = Date.now();
  let since = Math.max(0, num(sinceRaw, 0));
  if (since > 0) since = Math.max(0, since - 5000); // margen por relojes distintos; los upserts son idempotentes
  let serverTime = now;
  const changes = {};

  const specs = [
    ["productos", "SELECT *, updated_at AS _ts FROM productos WHERE empresa_id = ? AND updated_at > ? ORDER BY updated_at ASC LIMIT ?"],
    ["clientes", "SELECT *, updated_at AS _ts FROM clientes WHERE empresa_id = ? AND updated_at > ? ORDER BY updated_at ASC LIMIT ?"],
    ["existencias", `SELECT e.almacen_id, e.producto_id, e.cantidad, e.updated_at, e.updated_at AS _ts
      FROM existencias e JOIN almacenes a ON a.id = e.almacen_id
      WHERE a.empresa_id = ? AND e.updated_at > ? ORDER BY e.updated_at ASC LIMIT ?`],
    ["turnos_caja", `SELECT *, MAX(abierto_at, COALESCE(cerrado_at, 0)) AS _ts FROM turnos_caja
      WHERE empresa_id = ? AND MAX(abierto_at, COALESCE(cerrado_at, 0)) > ? ORDER BY _ts ASC LIMIT ?`],
    ["cotizaciones", "SELECT *, created_at AS _ts FROM cotizaciones WHERE empresa_id = ? AND created_at > ? ORDER BY created_at ASC LIMIT ?"],
    ["vales_tienda", "SELECT *, created_at AS _ts FROM vales_tienda WHERE empresa_id = ? AND created_at > ? ORDER BY created_at ASC LIMIT ?"],
    ["ventas", "SELECT *, synced_at AS _ts FROM ventas WHERE empresa_id = ? AND synced_at > ? ORDER BY synced_at ASC LIMIT ?"]
  ];

  const results = await Promise.all(
    specs.map(([, sql]) => db.prepare(sql).bind(empresaId, since, CHANGES_LIMIT).all())
  );

  specs.forEach(([col], i) => {
    const rows = results[i].results || [];
    if (rows.length >= CHANGES_LIMIT) {
      const last = num(rows[rows.length - 1]._ts, 0);
      if (last > 0) serverTime = Math.min(serverTime, last); // no saltar filas si hay más páginas
    }
    changes[col] = rows.map((r) => {
      const { _ts, ...rest } = r;
      return rest;
    });
  });

  changes.cotizaciones = changes.cotizaciones.map(parseCotizacion);
  await attachVentaChildren(db, changes.ventas);

  return json({ ok: true, empresa_id: empresaId, changes, server_time: serverTime });
}

async function attachVentaChildren(db, ventas) {
  if (!ventas.length) return;
  const byId = new Map(ventas.map((v) => [v.id, v]));
  ventas.forEach((v) => { v.detalles = []; v.pagos = {}; });
  const ids = [...byId.keys()];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const ph = chunk.map(() => "?").join(",");
    const [det, pay] = await Promise.all([
      db.prepare(`SELECT * FROM venta_detalles WHERE venta_id IN (${ph})`).bind(...chunk).all(),
      db.prepare(`SELECT venta_id, metodo, monto FROM venta_pagos WHERE venta_id IN (${ph})`).bind(...chunk).all()
    ]);
    (det.results || []).forEach((d) => byId.get(d.venta_id)?.detalles.push({ ...d, nombre: d.descripcion }));
    (pay.results || []).forEach((p) => {
      const v = byId.get(p.venta_id);
      if (v) v.pagos[p.metodo] = num(p.monto);
    });
  }
}

// ---------- Sync ----------
function metodoDesdeVenta(d) {
  if (d.es_efectivo) return "efectivo";
  if (d.es_tarjeta) return "tarjeta";
  const n = String(d.metodo_pago_nombre || "").toLowerCase();
  if (n.includes("transfer")) return "transferencia";
  if (n.includes("cr\u00e9dito") || n.includes("credito")) return "credito";
  if (n.includes("vale")) return "vale";
  return null;
}

async function buildStatements(db, col, id, d, empresaId, now, body) {
  if (col === "productos") {
    return [db.prepare(`
      INSERT INTO productos (id, empresa_id, sku, codigo_barras, nombre, categoria, unidad, tipo, precio_venta, costo_promedio, itbis_aplicable, punto_reorden, activo, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        nombre = excluded.nombre,
        categoria = excluded.categoria,
        unidad = excluded.unidad,
        precio_venta = excluded.precio_venta,
        costo_promedio = excluded.costo_promedio,
        itbis_aplicable = excluded.itbis_aplicable,
        punto_reorden = excluded.punto_reorden,
        activo = excluded.activo,
        updated_at = excluded.updated_at
      WHERE productos.empresa_id = excluded.empresa_id
    `).bind(
      id, empresaId, txt(d.sku) || id, txt(d.codigo_barras), txt(d.nombre) || id,
      txt(d.categoria), txt(d.unidad) || "UND", txt(d.tipo) || "simple",
      num(d.precio_venta), num(d.costo_promedio), d.itbis_aplicable ? 1 : 0,
      num(d.punto_reorden), d.activo !== undefined ? (d.activo ? 1 : 0) : 1, num(d.updated_at, now)
    )];
  }

  if (col === "existencias") {
    if (!d.almacen_id || !d.producto_id) throw new Error("Existencia sin almacen_id/producto_id");
    return [db.prepare(`
      INSERT INTO existencias (almacen_id, producto_id, cantidad, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(almacen_id, producto_id) DO UPDATE SET
        cantidad = excluded.cantidad,
        updated_at = excluded.updated_at
    `).bind(d.almacen_id, d.producto_id, num(d.cantidad), num(d.updated_at, now))];
  }

  if (col === "kardex_movimientos") {
    return [db.prepare(`
      INSERT OR IGNORE INTO kardex_movimientos (
        id, empresa_id, sucursal_id, almacen_id, producto_id, tipo_mov,
        referencia_tipo, referencia_id, cantidad, costo_unitario,
        saldo_cantidad, saldo_costo_prom, usuario_id, nota, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      id, empresaId, d.sucursal_id || "suc-1", d.almacen_id || "alm-1", d.producto_id, d.tipo_mov,
      d.referencia_tipo || "sync", txt(d.referencia_id) || txt(d.referencia), num(d.cantidad),
      num(d.costo_unitario), num(d.saldo_cantidad), num(d.saldo_costo_prom), txt(d.usuario_id),
      txt(d.nota) || txt(d.referencia), num(d.created_at, now)
    )];
  }

  if (col === "turnos_caja") {
    return [db.prepare(`
      INSERT INTO turnos_caja (
        id, empresa_id, sucursal_id, caja_id, usuario_id, estado,
        fondo_inicial, efectivo_esperado, efectivo_contado, diferencia,
        arqueo_json, observaciones, abierto_at, cerrado_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        estado = excluded.estado,
        efectivo_esperado = excluded.efectivo_esperado,
        efectivo_contado = excluded.efectivo_contado,
        diferencia = excluded.diferencia,
        arqueo_json = excluded.arqueo_json,
        observaciones = excluded.observaciones,
        cerrado_at = excluded.cerrado_at
      WHERE turnos_caja.empresa_id = excluded.empresa_id
        AND NOT (turnos_caja.estado = 'cerrado' AND excluded.estado = 'abierto')
    `).bind(
      id, empresaId, d.sucursal_id || "suc-1", d.caja_id || "caja-1", d.usuario_id || "usr-2",
      d.estado || "abierto", num(d.fondo_inicial), num(d.efectivo_esperado), num(d.efectivo_contado),
      num(d.diferencia),
      d.arqueo_json ? (typeof d.arqueo_json === "string" ? d.arqueo_json : JSON.stringify(d.arqueo_json)) : null,
      txt(d.observaciones), num(d.abierto_at, now), d.cerrado_at ? num(d.cerrado_at) : null
    )];
  }

  if (col === "clientes") {
    return [db.prepare(`
      INSERT INTO clientes (id, empresa_id, nombre, rnc_cedula, telefono, email, limite_credito, saldo_cxc, activo, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        nombre = excluded.nombre,
        rnc_cedula = excluded.rnc_cedula,
        limite_credito = excluded.limite_credito,
        saldo_cxc = excluded.saldo_cxc,
        activo = excluded.activo,
        updated_at = excluded.updated_at
      WHERE clientes.empresa_id = excluded.empresa_id
    `).bind(
      id, empresaId, txt(d.nombre) || id, txt(d.rnc_cedula), txt(d.telefono), txt(d.email),
      num(d.limite_credito), num(d.saldo_cxc), d.activo !== undefined ? (d.activo ? 1 : 0) : 1, num(d.updated_at, now)
    )];
  }

  if (col === "vales_tienda") {
    return [db.prepare(`
      INSERT INTO vales_tienda (id, empresa_id, codigo, cliente_id, monto_inicial, saldo_disponible, estado, vence_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        saldo_disponible = excluded.saldo_disponible,
        estado = excluded.estado
      WHERE vales_tienda.empresa_id = excluded.empresa_id
    `).bind(
      id, empresaId, txt(d.codigo) || id, txt(d.cliente_id), num(d.monto_inicial),
      num(d.saldo_disponible), d.estado || "activo", d.vence_at || null, num(d.created_at, now)
    )];
  }

  if (col === "cotizaciones") {
    return [db.prepare(`
      INSERT INTO cotizaciones (id, empresa_id, sucursal_id, numero, cliente_id, vendedor_id, subtotal, descuento, itbis, total, estado, items_json, vence_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        estado = excluded.estado
      WHERE cotizaciones.empresa_id = excluded.empresa_id
    `).bind(
      id, empresaId, d.sucursal_id || "suc-1", txt(d.numero) || id, txt(d.cliente_id),
      txt(d.vendedor_id), num(d.subtotal), num(d.descuento), num(d.itbis), num(d.total),
      d.estado || "abierta", JSON.stringify(d.items || []), d.vence_at || null, num(d.created_at, now)
    )];
  }

  if (col === "ventas") return buildVentaStatements(db, id, d, empresaId, now);

  if (GENERIC_COLS.has(col)) {
    const data = JSON.stringify(d);
    if (data.length > MAX_JSON_BYTES) throw new Error(`Registro de ${col} demasiado grande`);
    return [db.prepare(`
      INSERT INTO pos_records (col, id, empresa_id, sucursal_id, usuario_id, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(col, id) DO UPDATE SET
        data_json = excluded.data_json,
        updated_at = excluded.updated_at,
        usuario_id = excluded.usuario_id
      WHERE pos_records.empresa_id = excluded.empresa_id
    `).bind(col, id, empresaId, body?.sucursal_id || d.sucursal_id || "suc-1", txt(body?.usuario_id), num(d.updated_at, now), data)];
  }

  throw new Error(`Colecci\u00f3n no soportada: ${col}`);
}

async function buildVentaStatements(db, id, d, empresaId, now) {
  const ncf = txt(d.ncf);
  if (!ncf) throw new Error("Venta sin NCF");

  // NCF único por empresa (la tabla no tiene índice único; ver migrations/0002_integridad.sql)
  const dup = await db.prepare("SELECT id FROM ventas WHERE empresa_id = ? AND ncf = ? AND id <> ?")
    .bind(empresaId, ncf, id).first();
  if (dup) throw new Error(`NCF duplicado ${ncf} (ya existe en la venta ${dup.id})`);

  const tipoEcf = d.tipo_ecf || ncf.slice(0, 3) || "E32";
  const stmts = [];

  stmts.push(db.prepare(`
    INSERT INTO ventas (
      id, empresa_id, sucursal_id, almacen_id, caja_id, turno_id,
      cajero_id, vendedor_id, cliente_id, cotizacion_id, tipo_ecf,
      ncf, ncf_modificado, subtotal, descuento, itbis, total,
      comision_vendedor, estado_fiscal, estado, created_at, synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendiente', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      subtotal = excluded.subtotal,
      descuento = excluded.descuento,
      itbis = excluded.itbis,
      total = excluded.total,
      comision_vendedor = excluded.comision_vendedor,
      estado = excluded.estado,
      synced_at = excluded.synced_at
    WHERE ventas.empresa_id = excluded.empresa_id
  `).bind(
    id, empresaId, d.sucursal_id || "suc-1", d.almacen_id || "alm-1", d.caja_id || "caja-1",
    d.turno_id || "trn-1", d.cajero_id || "usr-2", txt(d.vendedor_id), txt(d.cliente_id),
    txt(d.cotizacion_id), tipoEcf, ncf, txt(d.ncf_modificado), num(d.subtotal), num(d.descuento),
    num(d.itbis), num(d.total), num(d.comision_vendedor), d.estado || "completada",
    num(d.created_at, now), now
  ));

  // Detalles: se reemplazan completos (idempotente) y con ID por línea, para que dos líneas
  // del mismo producto (p. ej. con distintos toppings) no se pisen.
  if (Array.isArray(d.detalles) && d.detalles.length) {
    stmts.push(db.prepare("DELETE FROM venta_detalles WHERE venta_id = ?").bind(id));
    d.detalles.forEach((det, idx) => {
      const desc = [det.descripcion || det.nombre || det.producto_id, det.opciones].filter(Boolean).join(" \u00b7 ");
      stmts.push(db.prepare(`
        INSERT INTO venta_detalles (
          id, venta_id, producto_id, descripcion, cantidad,
          precio_unitario, costo_unitario, descuento, itbis, total_linea
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        `${id}-${idx}`, id, det.producto_id, desc, num(det.cantidad, 1), num(det.precio_unitario),
        num(det.costo_unitario), num(det.descuento), num(det.itbis), num(det.total_linea)
      ));
    });
  }

  // Pagos: si el cliente manda "pagos" se usan; si no, se deriva del método de pago de la venta.
  let pagos = null;
  if (d.pagos && typeof d.pagos === "object") {
    pagos = Object.entries(d.pagos).map(([metodo, monto]) => [metodo, num(monto)]);
  } else {
    const metodo = metodoDesdeVenta(d);
    if (metodo) pagos = [[metodo, num(d.total)]];
  }
  if (pagos) {
    const validos = pagos.filter(([m, v]) => v > 0 && ["efectivo", "tarjeta", "transferencia", "credito", "vale"].includes(m));
    if (validos.length) {
      stmts.push(db.prepare("DELETE FROM venta_pagos WHERE venta_id = ?").bind(id));
      validos.forEach(([metodo, monto]) => {
        stmts.push(db.prepare(`
          INSERT INTO venta_pagos (id, venta_id, metodo, monto, referencia, vale_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `).bind(`${id}-pay-${metodo}`, id, metodo, monto, txt(d.verifon_ticket), metodo === "vale" ? txt(d.vale_id) : null));
      });
    }
  }

  // La secuencia del servidor nunca queda detrás del último NCF recibido.
  const m = ncf.match(/^([A-Z]\d{2})(\d{10})$/);
  if (m) {
    stmts.push(db.prepare(`
      UPDATE secuencias_ncf
      SET secuencia_actual = MAX(secuencia_actual, ?)
      WHERE empresa_id = ? AND tipo_ecf = ? AND activo = 1
    `).bind(Number(m[2]) + 1, empresaId, m[1]));
  }

  return stmts;
}

async function handleSync(db, body, items, empresaId, user) {
  const now = Date.now();
  const syncedIds = [];
  const errors = [];

  for (const entry of items) {
    const col = entry?.col;
    const d = entry?.data && typeof entry.data === "object" ? entry.data : {};
    const id = entry?.id || d?.id;
    try {
      if (!col || !id) {
        errors.push({ id: id || null, col: col || null, error: "Falta 'col' o 'id'" });
        continue;
      }
      const stmts = await buildStatements(db, col, String(id), d, empresaId, now, body);
      await db.batch(stmts); // transacción: todo el registro o nada
      syncedIds.push(entry.id || id);
    } catch (itemErr) {
      errors.push({ id: id || null, col: col || null, error: itemErr.message });
    }
  }

  if (syncedIds.length > 0 || errors.length > 0) {
    try {
      await db.prepare(`
        INSERT INTO auditoria (empresa_id, sucursal_id, usuario_id, accion, entidad, entidad_id, detalle_json, ts)
        VALUES (?, ?, ?, 'sync.lote', 'multi', ?, ?, ?)
      `).bind(
        empresaId,
        body?.sucursal_id || "suc-1",
        txt(body?.usuario_id) || user || null,
        String(syncedIds[0] || errors[0]?.id || "-"),
        JSON.stringify({
          synced_count: syncedIds.length,
          errors_count: errors.length,
          first_error: errors[0] || null
        }),
        now
      ).run();
    } catch (_) {
      // la auditoría nunca debe tumbar la sincronización
    }
  }

  return json({
    ok: errors.length === 0,
    synced_ids: syncedIds,
    errors,
    synced_at: now
  });
}
