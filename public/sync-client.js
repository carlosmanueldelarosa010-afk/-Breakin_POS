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
  let isFlushing = false;
  let isPulling = false;
  let pendingRemoteRender = false;
  let pollTimer = null;
  let autoSyncBound = false;
  let changesUnsupportedUntil = 0; // si /api/changes responde 404, no insiste por 10 min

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
    // La cola y el último sync son lo crítico: se guardan siempre.
    try {
      localStorage.setItem(SYNC_CONFIG.storageKeyLastSync, String(lastSync));
      localStorage.setItem(SYNC_CONFIG.storageKeyQueue, JSON.stringify(syncQueue));
    } catch (err) {
      console.warn("No se pudo guardar la cola de sync:", err.message);
    }
    // El estado es una copia de caché: si no cabe (cuota llena), se omite sin romper nada.
    try {
      localStorage.setItem(SYNC_CONFIG.storageKeyState, JSON.stringify(state));
    } catch (err) {
      console.warn("Caché de estado omitida (localStorage lleno):", err.message);
    }
  }

  function getMatchKey(col, item) {
    if (!item || typeof item !== "object") return "";
    if (col === "existencias") {
      const alm = item.almacen_id || item.almacenId || "";
      const prod = item.producto_id || item.productoId || "";
      return `${alm}_${prod}`;
    }
    return String(item.id ?? "");
  }

  function getTimestamp(rec) {
    if (!rec || typeof rec !== "object") return 0;
    const raw = rec.updated_at ?? rec.updatedAt ?? rec.server_time ?? 0;
    const num = Number(raw);
    if (!Number.isNaN(num) && num > 0) return num;
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? 0 : parsed;
  }

  // GUARDIA ANTI-SOBRESCRITURA: determina si un registro entrante puede sobrescribir al local
  function shouldGuardOverwrite(col, incoming, existing) {
    if (!incoming || typeof incoming !== "object") return true;
    const key = getMatchKey(col, incoming);

    // 1. Si hay un cambio en cola para este mismo registro, no dejar que el remoto lo pise
    const hasPendingLocal = syncQueue.some(
      (qItem) => qItem.col === col && getMatchKey(col, qItem.data || { id: qItem.id }) === key
    );
    if (hasPendingLocal) {
      return true;
    }

    // 2. Si el registro local tiene un updated_at estrictamente mayor, proteger el local
    if (existing) {
      const localTs = getTimestamp(existing);
      const remoteTs = getTimestamp(incoming);
      if (localTs > 0 && remoteTs > 0 && localTs > remoteTs) {
        return true;
      }
    }

    return false;
  }

  function isUserActivelyEditing() {
    const el = document.activeElement;
    if (el && ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) {
      return true;
    }
    const hasOpenModal = Array.from(document.querySelectorAll(".modal-backdrop, .modal.open")).some(
      (m) => getComputedStyle(m).display !== "none"
    );
    return hasOpenModal;
  }

  // Aplica un registro entrante (desde bootstrap o /api/changes) al estado local
  function upsertRecord(col, incoming, options = { isLocalPush: false }) {
    if (!Array.isArray(state[col])) state[col] = [];
    const key = getMatchKey(col, incoming);
    const idx = state[col].findIndex((r) => getMatchKey(col, r) === key);
    const existing = idx !== -1 ? state[col][idx] : null;

    // Guardia anti-sobrescritura para registros que vienen de red/bootstrap
    if (!options.isLocalPush && shouldGuardOverwrite(col, incoming, existing)) {
      return false;
    }

    // Si es un producto o cliente inactivo, lo removemos de la lista activa
    if ((col === "productos" || col === "clientes") && Number(incoming.activo) === 0) {
      if (idx !== -1) state[col].splice(idx, 1);
      return true;
    }

    // Si es un turno cerrado, actualizamos su estado
    if (col === "turnos_caja" && incoming.estado && incoming.estado !== "abierto") {
      if (idx !== -1) state[col][idx] = { ...state[col][idx], ...incoming };
      return true;
    }

    // Si es una cotización ya no abierta, la quitamos de cotizaciones abiertas
    if (col === "cotizaciones" && incoming.estado && incoming.estado !== "abierta") {
      if (idx !== -1) state[col].splice(idx, 1);
      return true;
    }

    if (idx === -1) {
      state[col].push(incoming);
    } else {
      state[col][idx] = { ...state[col][idx], ...incoming };
    }
    return true;
  }

  // Notifica a tu interfaz para que re-renderice la vista actual
  function emitUpdate(source = "sync") {
    if (source === "remote" && isUserActivelyEditing()) {
      pendingRemoteRender = true;
      return;
    }
    pendingRemoteRender = false;
    window.dispatchEvent(new CustomEvent("breakpos:state-updated", {
      detail: { state, source, lastSync, queueLength: syncQueue.length }
    }));
  }

  // 1. Carga inicial completa desde D1 (/api/bootstrap) con guardia de cola pendiente
  async function bootstrap(empresaId = SYNC_CONFIG.empresaId) {
    SYNC_CONFIG.empresaId = empresaId;
    const url = `${SYNC_CONFIG.apiBase}/api/bootstrap?empresa_id=${encodeURIComponent(empresaId)}`;
    const res = await fetch(url, { credentials: "same-origin" });
    const json = await res.json().catch(() => ({}));

    if (!res.ok || !json.ok) {
      throw new Error(json.error || `Error ${res.status} en /api/bootstrap`);
    }

    const previousState = { ...state };
    const remoteData = json.data || {};
    const mergedState = { ...loadInitialState() };

    for (const col of Object.keys(mergedState)) {
      const remoteRows = Array.isArray(remoteData[col]) ? remoteData[col] : [];
      const prevRows = Array.isArray(previousState[col]) ? previousState[col] : [];
      const rowMap = new Map();

      for (const r of remoteRows) {
        rowMap.set(getMatchKey(col, r), r);
      }

      // Conservar registros locales más recientes o en cola de envío
      for (const p of prevRows) {
        const k = getMatchKey(col, p);
        const queued = syncQueue.some(
          (qItem) => qItem.col === col && getMatchKey(col, qItem.data || { id: qItem.id }) === k
        );
        const currentRemote = rowMap.get(k);
        if (queued || (currentRemote && getTimestamp(p) > getTimestamp(currentRemote))) {
          rowMap.set(k, p);
        }
      }

      mergedState[col] = Array.from(rowMap.values());
    }

    state = mergedState;

    if (json.server_time) {
      lastSync = Math.max(lastSync, Number(json.server_time));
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
      updated_at: now
    };

    // Actualización inmediata en este dispositivo con prioridad local
    upsertRecord(col, payloadData, { isLocalPush: true });

    // Reemplazar si ya existía el mismo registro pendiente en cola para evitar duplicados viejos
    const key = getMatchKey(col, payloadData);
    syncQueue = syncQueue.filter(
      (qItem) => !(qItem.col === col && getMatchKey(col, qItem.data || { id: qItem.id }) === key)
    );
    syncQueue.push({ col, id: recordId, data: payloadData });

    persistLocal();
    emitUpdate("local");

    await flushQueue();
  }

  // Envía todos los cambios pendientes en cola hacia POST /api/sync
  async function flushQueue() {
    if (isFlushing || syncQueue.length === 0 || !navigator.onLine) return;
    isFlushing = true;

    try {
      const batch = syncQueue.slice(0, 200);
      const res = await fetch(`${SYNC_CONFIG.apiBase}/api/sync`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...(SYNC_CONFIG.usuarioId ? { "x-user-id": String(SYNC_CONFIG.usuarioId) } : {}),
          ...(SYNC_CONFIG.sucursalId ? { "x-branch-id": String(SYNC_CONFIG.sucursalId) } : {})
        },
        body: JSON.stringify({
          empresa_id: SYNC_CONFIG.empresaId,
          sucursal_id: SYNC_CONFIG.sucursalId,
          usuario_id: SYNC_CONFIG.usuarioId,
          items: batch
        })
      });

      const json = await res.json().catch(() => null);
      // Éxito parcial: aunque json.ok sea false, los registros confirmados salen de la cola
      // y solo se reintentan los que fallaron (antes un solo error bloqueaba toda la cola).
      if (res.ok && json && Array.isArray(json.synced_ids)) {
        const syncedSet = new Set(json.synced_ids);
        syncQueue = syncQueue.filter((entry) => !syncedSet.has(entry.id));
        persistLocal();
        if (Array.isArray(json.errors) && json.errors.length) {
          console.warn("Registros con error de sync:", json.errors);
          window.dispatchEvent(new CustomEvent("breakpos:sync-errors", { detail: { errors: json.errors } }));
        }
        if (syncQueue.length && syncedSet.size > 0) setTimeout(flushQueue, 300);
      } else if (!res.ok) {
        console.warn(`Sync rechazado (${res.status}):`, json?.error || "sin detalle");
      }
    } catch (err) {
      console.warn("Cola pendiente de envío (sin red o error temporal):", err.message);
    } finally {
      isFlushing = false;
    }
  }

  // 3. Descargar cambios hechos en OTROS dispositivos (/api/changes)
  async function pullChanges() {
    if (isPulling || !navigator.onLine || Date.now() < changesUnsupportedUntil) return;
    isPulling = true;

    try {
      const url = `${SYNC_CONFIG.apiBase}/api/changes?empresa_id=${encodeURIComponent(SYNC_CONFIG.empresaId)}&since=${lastSync}`;
      const res = await fetch(url, { credentials: "same-origin" });
      if (res.status === 404) {
        changesUnsupportedUntil = Date.now() + 10 * 60 * 1000;
        return;
      }
      const json = await res.json().catch(() => null);

      if (!res.ok || !json || !json.ok) return;

      const changes = json.changes || {};
      let appliedAny = false;

      for (const [col, rows] of Object.entries(changes)) {
        if (!Array.isArray(rows) || rows.length === 0) continue;
        for (const row of rows) {
          const applied = upsertRecord(col, row, { isLocalPush: false });
          if (applied) appliedAny = true;
        }
      }

      if (json.server_time) {
        lastSync = Math.max(lastSync, Number(json.server_time));
      }

      persistLocal();
      if (appliedAny) {
        emitUpdate("remote");
      } else if (pendingRemoteRender && !isUserActivelyEditing()) {
        emitUpdate("remote");
      }
    } catch (err) {
      console.warn("Error al consultar /api/changes:", err.message);
    } finally {
      isPulling = false;
    }
  }

  // Ciclo completo: envía pendientes primero y luego trae cambios remotos
  async function syncNow() {
    await flushQueue();
    await pullChanges();
  }

  function startAutoSync(intervalMs = SYNC_CONFIG.pollIntervalMs) {
    stopAutoSync();
    pollTimer = setInterval(syncNow, intervalMs);

    if (autoSyncBound) return;
    autoSyncBound = true;
    window.addEventListener("online", syncNow);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        syncNow();
      }
    });
    document.addEventListener("focusout", () => {
      if (pendingRemoteRender && !isUserActivelyEditing()) {
        setTimeout(() => {
          if (pendingRemoteRender && !isUserActivelyEditing()) {
            emitUpdate("remote");
          }
        }, 150);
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
    if (opts.empresa_id && !opts.empresaId) SYNC_CONFIG.empresaId = opts.empresa_id;
    if (opts.sucursal_id && !opts.sucursalId) SYNC_CONFIG.sucursalId = opts.sucursal_id;
    if (opts.usuario_id !== undefined && opts.usuarioId === undefined) {
      SYNC_CONFIG.usuarioId = opts.usuario_id;
    }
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
    getState: () => state,
    getQueueLength: () => syncQueue.length
  };
})();
