(() => {
  const SYNC_CONFIG = {
    apiBase: "", // Deja "" si el frontend está servido en el mismo Worker, o pon "https://tu-worker.workers.dev"
    empresaId: "emp-1",
    sucursalId: "suc-1",
    usuarioId: null,
    pollIntervalMs: 5000, // Revisa cambios cada 5 segundos
    storageKeyState: "breakpos_state_v1",
    storageKeyLastSync: "breakpos_last_sync_v1",
    storageKeyQueue: "breakpos_sync_queue_v1"
  };

  let state = loadInitialState();
  let lastSync = Number(localStorage.getItem(SYNC_CONFIG.storageKeyLastSync) || 0);
  let syncQueue = loadQueue();
  let isSyncing = false;
  let pollTimer = null;

  function loadInitialState() {
    try {
      const saved = JSON.parse(localStorage.getItem(SYNC_CONFIG.storageKeyState) || "null");
      if (saved && typeof saved === "object") return saved;
    } catch (_) {}
    return {
      empresas: [],
      sucursales: [],
      cajas: [],
      usuarios: [],
      almacenes: [],
      productos: [],
      existencias: [],
      turnos_caja: [],
      clientes: [],
      vales_tienda: [],
      secuencias_ncf: [],
      cotizaciones: [],
      ventas: []
    };
  }

  function loadQueue() {
    try {
      const q = JSON.parse(localStorage.getItem(SYNC_CONFIG.storageKeyQueue) || "[]");
      return Array.isArray(q) ? q : [];
    } catch (_) {
      return [];
    }
  }

  function persistLocal() {
    localStorage.setItem(SYNC_CONFIG.storageKeyState, JSON.stringify(state));
    localStorage.setItem(SYNC_CONFIG.storageKeyLastSync, String(lastSync));
    localStorage.setItem(SYNC_CONFIG.storageKeyQueue, JSON.stringify(syncQueue));
  }

  function getMatchKey(col, item) {
    if (col === "existencias") {
      return `${item.almacen_id}::${item.producto_id}`;
    }
    return String(item.id);
  }

  // Aplica un registro entrante (desde bootstrap o /api/changes) al estado local
  function upsertRecord(col, incoming) {
    if (!Array.isArray(state[col])) state[col] = [];
    const key = getMatchKey(col, incoming);
    const idx = state[col].findIndex((r) => getMatchKey(col, r) === key);

    // Si es un producto o cliente inactivo, lo removemos de la lista activa
    if ((col === "productos" || col === "clientes") && Number(incoming.activo) === 0) {
      if (idx !== -1) state[col].splice(idx, 1);
      return;
    }

    // Si es un turno cerrado, lo quitamos de turnos abiertos o actualizamos su estado
    if (col === "turnos_caja" && incoming.estado && incoming.estado !== "abierto") {
      if (idx !== -1) state[col][idx] = { ...state[col][idx], ...incoming };
      return;
    }

    // Si es una cotización ya no abierta, la quitamos de cotizaciones abiertas
    if (col === "cotizaciones" && incoming.estado && incoming.estado !== "abierta") {
      if (idx !== -1) state[col].splice(idx, 1);
      return;
    }

    if (idx === -1) {
      state[col].push(incoming);
    } else {
      state[col][idx] = { ...state[col][idx], ...incoming };
    }
  }

  // Notifica a tu interfaz para que re-renderice la vista actual
  function emitUpdate(source = "sync") {
    window.dispatchEvent(new CustomEvent("breakpos:state-updated", {
      detail: { state, source, lastSync }
    }));
  }

  // 1. Carga inicial completa desde D1 (/api/bootstrap)
  async function bootstrap(empresaId = SYNC_CONFIG.empresaId) {
    SYNC_CONFIG.empresaId = empresaId;
    const url = `${SYNC_CONFIG.apiBase}/api/bootstrap?empresa_id=${encodeURIComponent(empresaId)}`;
    const res = await fetch(url);
    const json = await res.json();

    if (!res.ok || !json.ok) {
      throw new Error(json.error || "Error en /api/bootstrap");
    }

    state = {
      ...loadInitialState(),
      ...(json.data || {})
    };

    if (json.server_time) {
      lastSync = Number(json.server_time);
    }

    persistLocal();
    emitUpdate("bootstrap");
    return state;
  }

  // 2. Guardar cambio localmente + encolar y enviar a D1 (/api/sync)
  async function pushChange(col, data, id = null) {
    const now = Date.now();
    const recordId = id || data.id;
    const payloadData = {
      ...data,
      id: recordId,
      empresa_id: data.empresa_id || SYNC_CONFIG.empresaId,
      updated_at: data.updated_at || now
    };

    // Actualización inmediata en este dispositivo
    upsertRecord(col, payloadData);

    // Agregar a cola de envío
    const item = { col, id: recordId, data: payloadData };
    syncQueue.push(item);
    persistLocal();
    emitUpdate("local");

    await flushQueue();
  }

  // Envía todos los cambios pendientes en cola hacia POST /api/sync
  async function flushQueue() {
    if (isSyncing || syncQueue.length === 0 || !navigator.onLine) return;
    isSyncing = true;

    try {
      const batch = [...syncQueue];
      const res = await fetch(`${SYNC_CONFIG.apiBase}/api/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          empresa_id: SYNC_CONFIG.empresaId,
          sucursal_id: SYNC_CONFIG.sucursalId,
          usuario_id: SYNC_CONFIG.usuarioId,
          items: batch
        })
      });

      const json = await res.json();
      if (res.ok && json.ok) {
        const syncedSet = new Set(json.synced_ids || []);
        syncQueue = syncQueue.filter((entry) => !syncedSet.has(entry.id));
        if (json.synced_at) {
          lastSync = Math.max(lastSync, Number(json.synced_at));
        }
        persistLocal();
      }
    } catch (err) {
      console.warn("Cola pendiente de envío (sin red o error temporal):", err.message);
    } finally {
      isSyncing = false;
    }
  }

  // 3. Descargar cambios hechos en OTROS dispositivos (/api/changes)
  async function pullChanges() {
    if (isSyncing || !navigator.onLine) return;
    isSyncing = true;

    try {
      const url = `${SYNC_CONFIG.apiBase}/api/changes?empresa_id=${encodeURIComponent(SYNC_CONFIG.empresaId)}&since=${lastSync}`;
      const res = await fetch(url);
      const json = await res.json();

      if (!res.ok || !json.ok) return;

      const changes = json.changes || {};
      let hasChanges = false;

      for (const [col, rows] of Object.entries(changes)) {
        if (!Array.isArray(rows) || rows.length === 0) continue;
        hasChanges = true;
        for (const row of rows) {
          upsertRecord(col, row);
        }
      }

      if (json.server_time) {
        lastSync = Number(json.server_time);
      }

      persistLocal();
      if (hasChanges) {
        emitUpdate("remote");
      }
    } catch (err) {
      console.warn("Error al consultar /api/changes:", err.message);
    } finally {
      isSyncing = false;
    }
  }

  // Ciclo completo: envía pendientes y trae cambios remotos
  async function syncNow() {
    await flushQueue();
    await pullChanges();
  }

  function startAutoSync(intervalMs = SYNC_CONFIG.pollIntervalMs) {
    stopAutoSync();
    pollTimer = setInterval(syncNow, intervalMs);

    window.addEventListener("online", syncNow);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        syncNow();
      }
    });
  }

  function stopAutoSync() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function configure(opts = {}) {
    Object.assign(SYNC_CONFIG, opts);
  }

  window.BreakPOSync = {
    configure,
    bootstrap,
    pushChange,
    pullChanges,
    flushQueue,
    syncNow,
    startAutoSync,
    stopAutoSync,
    getState: () => state
  };
})();
