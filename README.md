# Breakin POS

POS en Cloudflare Workers + D1. `public/` (frontend) y `src/index.js` (API) se despliegan juntos.

## Estructura
- `public/index.html` · POS completo (offline-first, cola de sync en localStorage)
- `public/sync-client-v2.js` · cliente de sync (`BreakPOSync`), cargado por el HTML como `/sync-client-v2.js`
- `src/index.js` · Worker: `/api/health`, `/api/bootstrap`, `/api/sync`, `/api/changes`
- `migrations/` · SQL de integridad para D1
- `tests/worker.test.mjs` · pruebas del Worker (`npm test`, requiere Node 22+)

## Desplegar
    npm install
    npm test
    npx wrangler deploy        # Worker + archivos de public/ juntos, siempre

## Variables (wrangler.toml → [vars])
| Variable | Efecto |
|---|---|
| `ENABLE_CHANGES="1"` | Activa `/api/changes` (sync entre cajas). Probar primero con 2 equipos. |
| `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` | Exige sesión de Cloudflare Access en `/api/*`. `/api/health` muestra `auth: "access"`. |
| `ALLOWED_ORIGIN` | Orígenes CORS permitidos (coma). Por defecto ninguno: el frontend es mismo origen. |

## Proteger la API (hoy sin auth si no se definen las variables de Access)
1. Zero Trust → Access → Applications → Self-hosted → dominio del POS.
2. Copiar el AUD tag y el team domain a `[vars]` y `npx wrangler deploy`.

## Notas de datos (D1)
- `ventas` tiene `UNIQUE(empresa_id, ncf)`; el Worker además rechaza NCF repetidos y avanza `secuencias_ncf`.
- Colecciones sin tabla propia (`franquicias`, `gastos_menores`, `deliveryOrders`, …) se guardan en `pos_records`.
- `migrations/0002_integridad.sql` ya se aplicó en producción (2026-12-11).
