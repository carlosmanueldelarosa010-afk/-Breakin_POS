-- BreakPOS · migración de integridad. YA APLICADA en producción el 2026-12-11 (pasos 2, 3 y 4).
-- Se conserva en el repo como historial; es idempotente salvo el paso 4.
-- Aplicar con:  wrangler d1 execute breakpos --remote --file=migrations/0002_integridad.sql

-- 1) (Ya no hace falta) ventas ya tiene UNIQUE(empresa_id, ncf) en su definición.

-- 2) Índices para /api/changes
CREATE INDEX IF NOT EXISTS idx_productos_upd ON productos(empresa_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_clientes_upd ON clientes(empresa_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_ventas_synced ON ventas(empresa_id, synced_at);
CREATE INDEX IF NOT EXISTS idx_turnos_estado ON turnos_caja(empresa_id, estado);

-- 3) Alinear secuencias_ncf con los NCF ya emitidos (hoy está en 1 con ventas hasta ...0004)
UPDATE secuencias_ncf
SET secuencia_actual = MAX(
  secuencia_actual,
  COALESCE((
    SELECT MAX(CAST(substr(v.ncf, 4) AS INTEGER)) + 1
    FROM ventas v
    WHERE v.empresa_id = secuencias_ncf.empresa_id
      AND substr(v.ncf, 1, 3) = secuencias_ncf.tipo_ecf
  ), 1)
);

-- 4) OPCIONAL, revisar primero: dejar un solo turno abierto por caja (el más reciente).
--    Antes de ejecutar, confirma con:  SELECT id, caja_id, usuario_id, abierto_at FROM turnos_caja WHERE estado='abierto';
-- UPDATE turnos_caja
-- SET estado = 'cerrado',
--     cerrado_at = CAST(strftime('%s','now') AS INTEGER) * 1000,
--     observaciones = COALESCE(observaciones, '') || ' [cierre automático: turno duplicado]'
-- WHERE estado = 'abierto'
--   AND abierto_at < (SELECT MAX(t2.abierto_at) FROM turnos_caja t2
--                     WHERE t2.caja_id = turnos_caja.caja_id AND t2.estado = 'abierto');
