import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

const sql = new DatabaseSync(':memory:');
sql.exec(`
CREATE TABLE empresas(id TEXT PRIMARY KEY, nombre TEXT, activo INTEGER DEFAULT 1);
CREATE TABLE sucursales(id TEXT PRIMARY KEY, empresa_id TEXT, nombre TEXT, activo INTEGER DEFAULT 1);
CREATE TABLE cajas(id TEXT PRIMARY KEY, empresa_id TEXT, nombre TEXT, activo INTEGER DEFAULT 1);
CREATE TABLE usuarios(id TEXT PRIMARY KEY, empresa_id TEXT, sucursal_default_id TEXT, email TEXT, nombre TEXT, rol TEXT, comision_pct REAL, totp_enabled INTEGER, activo INTEGER DEFAULT 1);
CREATE TABLE almacenes(id TEXT PRIMARY KEY, empresa_id TEXT, nombre TEXT, activo INTEGER DEFAULT 1);
CREATE TABLE productos(id TEXT PRIMARY KEY, empresa_id TEXT, sku TEXT NOT NULL, codigo_barras TEXT, nombre TEXT NOT NULL, categoria TEXT, unidad TEXT, tipo TEXT, precio_venta REAL, costo_promedio REAL, itbis_aplicable INTEGER, punto_reorden REAL, activo INTEGER, updated_at INTEGER);
CREATE TABLE existencias(almacen_id TEXT, producto_id TEXT, cantidad REAL, updated_at INTEGER, PRIMARY KEY(almacen_id, producto_id));
CREATE TABLE turnos_caja(id TEXT PRIMARY KEY, empresa_id TEXT, sucursal_id TEXT, caja_id TEXT, usuario_id TEXT, estado TEXT, fondo_inicial REAL, efectivo_esperado REAL, efectivo_contado REAL, diferencia REAL, arqueo_json TEXT, observaciones TEXT, abierto_at INTEGER, cerrado_at INTEGER);
CREATE TABLE clientes(id TEXT PRIMARY KEY, empresa_id TEXT, nombre TEXT, rnc_cedula TEXT, telefono TEXT, email TEXT, limite_credito REAL, saldo_cxc REAL, activo INTEGER, updated_at INTEGER);
CREATE TABLE vales_tienda(id TEXT PRIMARY KEY, empresa_id TEXT, codigo TEXT, cliente_id TEXT, monto_inicial REAL, saldo_disponible REAL, estado TEXT, vence_at INTEGER, created_at INTEGER);
CREATE TABLE secuencias_ncf(id TEXT PRIMARY KEY, empresa_id TEXT, sucursal_id TEXT, tipo_ecf TEXT, prefijo TEXT, secuencia_actual INTEGER, secuencia_limite INTEGER, vence_at INTEGER, activo INTEGER DEFAULT 1);
CREATE TABLE cotizaciones(id TEXT PRIMARY KEY, empresa_id TEXT, sucursal_id TEXT, numero TEXT, cliente_id TEXT, vendedor_id TEXT, subtotal REAL, descuento REAL, itbis REAL, total REAL, estado TEXT, items_json TEXT, vence_at INTEGER, created_at INTEGER);
CREATE TABLE ventas(id TEXT PRIMARY KEY, empresa_id TEXT, sucursal_id TEXT, almacen_id TEXT, caja_id TEXT, turno_id TEXT, cajero_id TEXT, vendedor_id TEXT, cliente_id TEXT, cotizacion_id TEXT, tipo_ecf TEXT, ncf TEXT NOT NULL, ncf_modificado TEXT, subtotal REAL, descuento REAL, itbis REAL, total REAL, comision_vendedor REAL, estado_fiscal TEXT, estado TEXT, created_at INTEGER, synced_at INTEGER);
CREATE TABLE venta_detalles(id TEXT PRIMARY KEY, venta_id TEXT, producto_id TEXT, descripcion TEXT, cantidad REAL, precio_unitario REAL, costo_unitario REAL, descuento REAL, itbis REAL, total_linea REAL);
CREATE TABLE venta_pagos(id TEXT PRIMARY KEY, venta_id TEXT, metodo TEXT, monto REAL, referencia TEXT, vale_id TEXT);
CREATE TABLE kardex_movimientos(id TEXT PRIMARY KEY, empresa_id TEXT, sucursal_id TEXT, almacen_id TEXT, producto_id TEXT, tipo_mov TEXT, referencia_tipo TEXT, referencia_id TEXT, cantidad REAL, costo_unitario REAL, saldo_cantidad REAL, saldo_costo_prom REAL, usuario_id TEXT, nota TEXT, created_at INTEGER);
CREATE TABLE auditoria(id INTEGER PRIMARY KEY AUTOINCREMENT, empresa_id TEXT, sucursal_id TEXT, usuario_id TEXT, accion TEXT, entidad TEXT, entidad_id TEXT, detalle_json TEXT, ts INTEGER);
CREATE TABLE pos_records(col TEXT, id TEXT, empresa_id TEXT, sucursal_id TEXT, usuario_id TEXT, updated_at INTEGER, data_json TEXT, PRIMARY KEY(col,id));
INSERT INTO empresas VALUES('emp-1','Break',1);
INSERT INTO almacenes VALUES('alm-1','emp-1','Principal',1);
INSERT INTO secuencias_ncf VALUES('ncf-32','emp-1','suc-1','E32','E32',1,50000,NULL,1);
`);
sql.exec("CREATE UNIQUE INDEX idx_ventas_ncf_unico ON ventas(empresa_id, ncf)");

// Shim D1
function prep(s){ return { s, args:[], bind(...a){ this.args=a; return this; },
  async run(){ const st=sql.prepare(s); st.run(...this.args); return {success:true}; },
  async all(){ return {results: sql.prepare(s).all(...this.args)}; },
  async first(){ return sql.prepare(s).get(...this.args) ?? null; } }; }
const DB = { prepare: prep, async batch(stmts){ sql.exec('BEGIN'); try{ for(const st of stmts) sql.prepare(st.s).run(...st.args); sql.exec('COMMIT'); return stmts.map(()=>({success:true})); }catch(e){ sql.exec('ROLLBACK'); throw e; } } };
const env = { DB, ENABLE_CHANGES:'1' };

const call = async (method, path, body, e=env, headers={}) => {
  const r = await worker.fetch(new Request('https://x.test'+path,{method, headers:{'Content-Type':'application/json',...headers}, body: body?JSON.stringify(body):undefined}), e);
  return { status:r.status, body: await r.json() };
};
let fails=0; const ok=(c,m)=>{ console.log((c?'PASS ':'FAIL ')+m); if(!c) fails++; };

const venta = (id, ncf, extra={}) => ({ id, ncf, tipo_ecf:'E32', turno_id:'trn-1', cajero_id:'usr-2', subtotal:200, descuento:0, itbis:36, total:236, estado:'completada', created_at:1000, es_efectivo:true, metodo_pago_nombre:'Efectivo',
  detalles:[ {producto_id:'p1',descripcion:'Helado',opciones:'Oreo',cantidad:1,precio_unitario:100,itbis:18,total_linea:118}, {producto_id:'p1',descripcion:'Helado',opciones:'Fresa',cantidad:1,precio_unitario:100,itbis:18,total_linea:118} ], ...extra });

let r = await call('GET','/api/health'); ok(r.body.ok && r.body.auth==='DESACTIVADA','health responde y avisa auth desactivada');

r = await call('POST','/api/sync',{empresa_id:'emp-1',items:[{col:'ventas',id:'v1',data:venta('v1','E320000000005')}]});
ok(r.body.ok && r.body.synced_ids[0]==='v1','venta sincroniza');
ok(sql.prepare("SELECT count(*) c FROM venta_detalles WHERE venta_id='v1'").get().c===2,'2 líneas del mismo producto se conservan (antes se perdía 1)');
ok(sql.prepare("SELECT metodo,monto FROM venta_pagos WHERE venta_id='v1'").get()?.metodo==='efectivo','pago derivado de es_efectivo');
ok(sql.prepare("SELECT secuencia_actual s FROM secuencias_ncf").get().s===6,'secuencia NCF avanza a 6');

r = await call('POST','/api/sync',{empresa_id:'emp-1',items:[{col:'ventas',id:'v1',data:venta('v1','E320000000005')}]});
ok(r.body.ok && sql.prepare("SELECT count(*) c FROM venta_detalles").get().c===2 && sql.prepare("SELECT count(*) c FROM venta_pagos").get().c===1,'reenvío es idempotente (sin duplicar detalles ni pagos)');

r = await call('POST','/api/sync',{empresa_id:'emp-1',items:[{col:'ventas',id:'v2',data:venta('v2','E320000000005')}]});
ok(!r.body.ok && /NCF duplicado/.test(r.body.errors[0].error) && sql.prepare("SELECT count(*) c FROM ventas").get().c===1,'NCF duplicado en otra venta se rechaza');

r = await call('POST','/api/sync',{empresa_id:'emp-1',items:[
  {col:'franquicias',id:'f1',data:{id:'f1',nombre:'Franq 1'}},
  {col:'productos',id:'p1',data:{id:'p1',nombre:'Helado',precio_venta:100,itbis_aplicable:true}},
  {col:'colecion_rara',id:'x1',data:{}} ]});
ok(r.body.synced_ids.length===2 && r.body.errors.length===1,'éxito parcial: 2 guardados, 1 error, sin bloquear');
ok(sql.prepare("SELECT count(*) c FROM pos_records WHERE col='franquicias'").get().c===1,'colección extra guardada en pos_records');

// venta con rollback: detalle inválido (producto_id null no rompe) -> forzamos error con total_linea no numérico no rompe; probamos atomicidad con tabla bloqueada
sql.exec("CREATE TRIGGER boom BEFORE INSERT ON venta_pagos WHEN NEW.venta_id='v3' BEGIN SELECT RAISE(ABORT,'boom'); END;");
r = await call('POST','/api/sync',{empresa_id:'emp-1',items:[{col:'ventas',id:'v3',data:venta('v3','E320000000006')}]});
ok(!r.body.ok && sql.prepare("SELECT count(*) c FROM ventas WHERE id='v3'").get().c===0 && sql.prepare("SELECT count(*) c FROM venta_detalles WHERE venta_id='v3'").get().c===0,'si falla un paso, la venta no queda a medias (rollback)');
sql.exec("DROP TRIGGER boom");

// tenant: empresa del registro no se respeta
r = await call('POST','/api/sync',{empresa_id:'emp-1',items:[{col:'clientes',id:'c9',data:{id:'c9',empresa_id:'emp-OTRA',nombre:'X'}}]});
ok(sql.prepare("SELECT empresa_id e FROM clientes WHERE id='c9'").get().e==='emp-1','empresa_id del registro se ignora (usa la del lote)');

r = await call('GET','/api/changes?since=0');
ok(r.body.ok && r.body.changes.ventas.length===1 && r.body.changes.ventas[0].detalles.length===2 && r.body.changes.ventas[0].pagos.efectivo===236,'/api/changes devuelve ventas con detalles y pagos');
ok(r.body.changes.productos.length===1 && typeof r.body.server_time==='number','/api/changes devuelve productos y server_time');
const t = r.body.server_time + 60000;
r = await call('GET','/api/changes?since='+t);
ok(Object.values(r.body.changes).every(a=>a.length===0),'since futuro => sin cambios');

r = await call('GET','/api/bootstrap'); ok(r.body.ok && r.body.server_time && !('email' in (r.body.data.usuarios[0]||{})),'bootstrap ok y sin emails');
r = await call('GET','/api/bootstrap?empresa_id=x;DROP'); ok(r.status===400,'empresa_id inválido => 400');

// Auth activada sin token
const envAuth = { DB, ACCESS_TEAM_DOMAIN:'team.cloudflareaccess.com', ACCESS_AUD:'abc' };
r = await call('GET','/api/bootstrap',null,envAuth); ok(r.status===401,'con Access configurado y sin token => 401');
r = await call('POST','/api/sync',{items:[]},envAuth); ok(r.status===401,'sync sin token => 401');
r = await call('GET','/api/health',null,envAuth); ok(r.status===200 && r.body.auth==='access','health sigue público');
r = await call('GET','/api/bootstrap',null,envAuth,{'Cf-Access-Jwt-Assertion':'a.b.c'}); ok(r.status===401,'token basura => 401');

r = await call('GET','/api/changes?since=0',null,{DB}); ok(r.status===404,'/api/changes apagado por defecto => 404 (igual que antes)');
// CORS
let resp = await worker.fetch(new Request('https://x.test/api/health',{headers:{Origin:'https://evil.test'}}), env);
ok(!resp.headers.get('Access-Control-Allow-Origin'),'sin CORS comodín para orígenes ajenos');
console.log(fails? `\n${fails} FALLAS`:'\nTODO OK'); process.exit(fails?1:0);
