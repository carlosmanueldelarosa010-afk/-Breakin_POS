const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Content-Type": "application/json; charset=utf-8"
};

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path.startsWith("/api/")) {
        if (!env.DB) {
          return jsonRes({
            ok: false,
            error: "Falta el binding D1 'DB' en wrangler.toml o Settings -> Bindings"
          }, 500);
        }

        if (request.method === "GET" && path === "/api/health") {
          return jsonRes({
            ok: true,
            service: "breakin-pos",
            fase: 1,
            ts: Date.now()
          });
        }

        if (request.method === "GET" && path === "/api/bootstrap") {
          const empresaId = url.searchParams.get("empresa_id") || "emp-1";
          return await handleBootstrap(env.DB, empresaId);
        }

        if (request.method === "POST" && path === "/api/sync") {
          const body = await request.json();
          const items = Array.isArray(body?.items) ? body.items : [];
          return await handleSync(env.DB, body, items);
        }

        return jsonRes({ ok: false, error: "Ruta API no encontrada" }, 404);
      }

      if (env.ASSETS) {
        return await env.ASSETS.fetch(request);
      }

      return new Response("Frontend no encontrado en /public", { status: 404 });
    } catch (err) {
      return jsonRes({ ok: false, error: err.message || "Error interno del Worker" }, 500);
    }
  }
};

async function handleBootstrap(db, empresaId) {
  const [
    empresas,
    sucursales,
    cajas,
    usuarios,
    almacenes,
    productos,
    existencias,
    turnosAbiertos,
    clientes,
    valesTienda,
    secuenciasNcf,
    cotizaciones
  ] = await Promise.all([
    db.prepare("SELECT * FROM empresas WHERE id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT * FROM sucursales WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT * FROM cajas WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
    db.prepare("SELECT id, empresa_id, sucursal_default_id, email, nombre, rol, comision_pct, totp_enabled, activo FROM usuarios WHERE empresa_id = ? AND activo = 1").bind(empresaId).all(),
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

  return jsonRes({
    ok: true,
    empresa_id: empresaId,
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
      cotizaciones: cotizaciones.results || []
    }
  });
}

async function handleSync(db, body, items) {
  const empresaId = body?.empresa_id || "emp-1";
  const now = Date.now();
  const syncedIds = [];
  const errors = [];

  for (const entry of items) {
    const col = entry?.col;
    const d = entry?.data || {};
    const id = entry?.id || d?.id;

    try {
      if (!col || !id) {
        errors.push({ id: id || null, error: "Falta 'col' o 'id'" });
        continue;
      }

      if (col === "productos") {
        await db.prepare(`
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
        `).bind(
          id,
          d.empresa_id || empresaId,
          d.sku,
          d.codigo_barras || null,
          d.nombre,
          d.categoria || null,
          d.unidad || "UND",
          d.tipo || "simple",
          Number(d.precio_venta || 0),
          Number(d.costo_promedio || 0),
          d.itbis_aplicable ? 1 : 0,
          Number(d.punto_reorden || 0),
          d.activo !== undefined ? (d.activo ? 1 : 0) : 1,
          Number(d.updated_at || now)
        ).run();
      } else if (col === "existencias") {
        await db.prepare(`
          INSERT INTO existencias (almacen_id, producto_id, cantidad, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(almacen_id, producto_id) DO UPDATE SET
            cantidad = excluded.cantidad,
            updated_at = excluded.updated_at
        `).bind(
          d.almacen_id,
          d.producto_id,
          Number(d.cantidad || 0),
          Number(d.updated_at || now)
        ).run();
      } else if (col === "kardex_movimientos") {
        await db.prepare(`
          INSERT OR IGNORE INTO kardex_movimientos (
            id, empresa_id, sucursal_id, almacen_id, producto_id, tipo_mov,
            referencia_tipo, referencia_id, cantidad, costo_unitario,
            saldo_cantidad, saldo_costo_prom, usuario_id, nota, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          id,
          d.empresa_id || empresaId,
          d.sucursal_id || "suc-1",
          d.almacen_id || "alm-1",
          d.producto_id,
          d.tipo_mov,
          d.referencia_tipo || "sync",
          d.referencia_id || d.referencia || null,
          Number(d.cantidad || 0),
          Number(d.costo_unitario || 0),
          Number(d.saldo_cantidad || 0),
          Number(d.saldo_costo_prom || 0),
          d.usuario_id || null,
          d.nota || d.referencia || null,
          Number(d.created_at || now)
        ).run();
      } else if (col === "turnos_caja") {
        await db.prepare(`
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
        `).bind(
          id,
          d.empresa_id || empresaId,
          d.sucursal_id || "suc-1",
          d.caja_id || "caja-1",
          d.usuario_id || "usr-2",
          d.estado || "abierto",
          Number(d.fondo_inicial || 0),
          Number(d.efectivo_esperado || 0),
          Number(d.efectivo_contado || 0),
          Number(d.diferencia || 0),
          d.arqueo_json ? JSON.stringify(d.arqueo_json) : null,
          d.observaciones || null,
          Number(d.abierto_at || now),
          d.cerrado_at ? Number(d.cerrado_at) : null
        ).run();
      } else if (col === "clientes") {
        await db.prepare(`
          INSERT INTO clientes (id, empresa_id, nombre, rnc_cedula, telefono, email, limite_credito, saldo_cxc, activo, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
          ON CONFLICT(id) DO UPDATE SET
            nombre = excluded.nombre,
            rnc_cedula = excluded.rnc_cedula,
            limite_credito = excluded.limite_credito,
            saldo_cxc = excluded.saldo_cxc,
            updated_at = excluded.updated_at
        `).bind(
          id,
          d.empresa_id || empresaId,
          d.nombre,
          d.rnc_cedula || null,
          d.telefono || null,
          d.email || null,
          Number(d.limite_credito || 0),
          Number(d.saldo_cxc || 0),
          Number(d.updated_at || now)
        ).run();
      } else if (col === "vales_tienda") {
        await db.prepare(`
          INSERT INTO vales_tienda (id, empresa_id, codigo, cliente_id, monto_inicial, saldo_disponible, estado, vence_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            saldo_disponible = excluded.saldo_disponible,
            estado = excluded.estado
        `).bind(
          id,
          d.empresa_id || empresaId,
          d.codigo,
          d.cliente_id || null,
          Number(d.monto_inicial || 0),
          Number(d.saldo_disponible || 0),
          d.estado || "activo",
          d.vence_at || null,
          Number(d.created_at || now)
        ).run();
      } else if (col === "cotizaciones") {
        await db.prepare(`
          INSERT INTO cotizaciones (id, empresa_id, sucursal_id, numero, cliente_id, vendedor_id, subtotal, descuento, itbis, total, estado, items_json, vence_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            estado = excluded.estado
        `).bind(
          id,
          d.empresa_id || empresaId,
          d.sucursal_id || "suc-1",
          d.numero,
          d.cliente_id || null,
          d.vendedor_id || null,
          Number(d.subtotal || 0),
          Number(d.descuento || 0),
          Number(d.itbis || 0),
          Number(d.total || 0),
          d.estado || "abierta",
          JSON.stringify(d.items || []),
          d.vence_at || null,
          Number(d.created_at || now)
        ).run();
      } else if (col === "ventas") {
        await db.prepare(`
          INSERT INTO ventas (
            id, empresa_id, sucursal_id, almacen_id, caja_id, turno_id,
            cajero_id, vendedor_id, cliente_id, cotizacion_id, tipo_ecf,
            ncf, ncf_modificado, subtotal, descuento, itbis, total,
            comision_vendedor, estado_fiscal, estado, created_at, synced_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendiente', ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            estado = excluded.estado,
            synced_at = excluded.synced_at
        `).bind(
          id,
          d.empresa_id || empresaId,
          d.sucursal_id || "suc-1",
          d.almacen_id || "alm-1",
          d.caja_id || "caja-1",
          d.turno_id || "trn-1",
          d.cajero_id || "usr-2",
          d.vendedor_id || null,
          d.cliente_id || null,
          d.cotizacion_id || null,
          d.tipo_ecf || "E32",
          d.ncf,
          d.ncf_modificado || null,
          Number(d.subtotal || 0),
          Number(d.descuento || 0),
          Number(d.itbis || 0),
          Number(d.total || 0),
          Number(d.comision_vendedor || 0),
          d.estado || "completada",
          Number(d.created_at || now),
          now
        ).run();

        if (Array.isArray(d.detalles)) {
          for (const det of d.detalles) {
            await db.prepare(`
              INSERT OR IGNORE INTO venta_detalles (
                id, venta_id, producto_id, descripcion, cantidad,
                precio_unitario, costo_unitario, descuento, itbis, total_linea
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).bind(
              det.id || `${id}-${det.producto_id}`,
              id,
              det.producto_id,
              det.descripcion || det.nombre || det.producto_id,
              Number(det.cantidad || 1),
              Number(det.precio_unitario || 0),
              Number(det.costo_unitario || 0),
              Number(det.descuento || 0),
              Number(det.itbis || 0),
              Number(det.total_linea || 0)
            ).run();
          }
        }

        if (d.pagos && typeof d.pagos === "object") {
          for (const [metodo, monto] of Object.entries(d.pagos)) {
            const valMonto = Number(monto || 0);
            if (valMonto > 0 && ["efectivo", "tarjeta", "transferencia", "credito", "vale"].includes(metodo)) {
              await db.prepare(`
                INSERT OR IGNORE INTO venta_pagos (id, venta_id, metodo, monto, referencia, vale_id)
                VALUES (?, ?, ?, ?, ?, ?)
              `).bind(
                `${id}-pay-${metodo}`,
                id,
                metodo,
                valMonto,
                null,
                metodo === "vale" ? (d.vale_id || null) : null
              ).run();
            }
          }
        }
      } else {
        errors.push({ id, error: `Colección no soportada: ${col}` });
        continue;
      }

      syncedIds.push(id);
    } catch (itemErr) {
      errors.push({ id, error: itemErr.message });
    }
  }

  if (syncedIds.length > 0) {
    await db.prepare(`
      INSERT INTO auditoria (empresa_id, sucursal_id, usuario_id, accion, entidad, entidad_id, detalle_json, ts)
      VALUES (?, ?, ?, 'sync.lote', 'multi', ?, ?, ?)
    `).bind(
      empresaId,
      body?.sucursal_id || "suc-1",
      body?.usuario_id || null,
      syncedIds[0],
      JSON.stringify({ synced_count: syncedIds.length, errors_count: errors.length }),
      now
    ).run();
  }

  return jsonRes({
    ok: errors.length === 0,
    synced_ids: syncedIds,
    errors,
    synced_at: now
  });
}
