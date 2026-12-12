// server.js
// Servidor chico para configurar los requerimientos de cada escenario (2027,
// colonia...) desde un front simple, en vez de editar JSON a mano. Sirve una
// página estática (public/index.html) y estos endpoints:
//
//   GET  /api/tenant                         -> { id, tenants }: dispositivo elegido (crianza, losmirasoles...)
//   PUT  /api/tenant                         -> { id }: cambia de dispositivo (todo pasa a leer/subir a https://<id>.cimbrapp.online)
//   GET  /api/escenarios                     -> { escenarios, actualId }: recorridos de CIMBRAPP (el actual no se elige) + los configurados acá
//   POST /api/escenarios                     -> { id, copiarDe }: crea la configuración de un recorrido de CIMBRAPP (copiando otra o vacía)
//   GET  /api/escenarios/:id/reglas          -> { reglas, errores, ventanas }: horario institucional, jornadas y
//                                               cómo quedan las ventanas de llegada/salida de cada jornada
//   PUT  /api/escenarios/:id/reglas          -> valida y guarda data/escenarios/<id>/reglas.json
//   GET  /api/escenario-activo               -> { id } del escenario elegido en el front (el que arma node index.js)
//   PUT  /api/escenario-activo               -> guarda data/escenario_activo.json
//   GET  /api/personas                       -> personas activas desde CIMBRAPP (misma base para todos los escenarios)
//   GET  /api/escenarios/:id/:dato           -> lee data/escenarios/<id>/<dato>.json
//   PUT  /api/escenarios/:id/:dato           -> guarda data/escenarios/<id>/<dato>.json completo
//   GET  /api/escenarios/:id/ultimo-armado   -> resumen y avisos del último node index.js (output/<id>/)
//   POST /api/armado  { id, modo }           -> corre node index.js (arma Y SUBE el recorrido activo) en segundo plano.
//                                               modo: TODO | INGRESOS (sube solo ingresos) | EGRESOS (arma los
//                                               egresos sobre los ingresos que hay en CIMBRAPP, sin tocarlos)
//   GET  /api/armado?desde=N                 -> estado del armado en curso o el último: { corriendo, escenario, inicio,
//                                               fin, codigo, lineas (desde la N), total }
//   POST /api/escenarios/:id/subir           -> vuelve a subir el último armado guardado (si la subida falló)
//   GET  /api/escenarios/:id/jornadas              -> jornada real de cada persona según la propuesta de CIMBRAPP
//   GET  /api/escenarios/:id/jornadas.docx         -> lo mismo, en Word (botón "Descargar en Word")
//   POST /api/escenarios/:id/indicaciones/interpretar  { texto } -> Claude lo traduce a indicaciones
//                                               (NO las guarda: el front las muestra y, si se confirman, hace PUT)
//
// :dato es uno de:
//   preferencias        { `${personaId}#${indice}`: [{ tipo, valor }] }  (cuelgan de cada DIRECCIÓN;
//                        se acepta el formato viejo, solo personaId, como dirección 0)
//   interjurisdiccional { `${personaId}#${indice}`: true }  solo los que SÍ lo son. No existe en
//                        CIMBRAPP: es una key que agregamos nosotros por afuera.
//   direcciones         { personaId: { ingreso: 1, egreso: 0 } }  índices desde 0: dónde se BUSCA y
//                        dónde se DEJA (sin dato = la primera)
//   ignorados           { personaId: true }  solo los que NO cuentan en ese escenario
//   indicaciones        { id: indicacion }  pedidos que el armado respeta siempre (ver indicaciones.js)
//
// La clave de la API de Anthropic (para interpretar indicaciones) va en un archivo .env
// al lado de este, con la línea ANTHROPIC_API_KEY=... (no se sube a git).
//
// Uso: node server.js   (puerto 3800 por defecto, PORT=xxxx para cambiarlo)

const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ENV = path.join(__dirname, '.env');
if (fs.existsSync(ENV)) process.loadEnvFile(ENV);
const { TENANTS, leerTenantActivo, guardarTenantActivo } = require('./tenants');
const { jornadaDe, agruparCasas, obtenerMatrizTiempos, aplicarTenant, obtenerPersonas, obtenerRecorridosCimbrapp, cargarVehiculos, subirConservando, obtenerPropuesta, construirModelo, aplicarEscenario, CONFIG } = require('./solver');
const { interpretar } = require('./indicaciones');
const { informeJornadas } = require('./informeWord');
const { existeEscenario, listarEscenarios, crearEscenario, obtenerEscenario, validarReglas, construirCategorias, resumenCategorias } = require('./escenarios');
const { TIPOS, leerDato, guardarDato, leerReglas, guardarReglas, leerEscenarioActivo, guardarEscenarioActivo } = require('./datosEscenario');

const PORT = process.env.PORT || 3800;

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Dispositivo (tenant) de CIMBRAPP: crianza, losmirasoles... Todo lo demás (personas, recorridos,
// configuración) es del dispositivo elegido.
app.get('/api/tenant', (req, res) => {
  res.json({ id: leerTenantActivo(), tenants: TENANTS });
});

app.put('/api/tenant', (req, res) => {
  const id = String((req.body || {}).id || '');
  if (armado && armado.corriendo) return res.status(409).json({ error: 'Hay un armado en curso: esperá a que termine para cambiar de dispositivo.' });
  try {
    guardarTenantActivo(id);
    aplicarTenant(id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Recorridos: los de CIMBRAPP (el "actual" no se puede elegir) + los que tienen configuración acá
// y todavía no se subieron nunca.
app.get('/api/escenarios', async (req, res) => {
  const locales = listarEscenarios();
  let cimbrapp = null;
  let errorCimbrapp = null;
  try {
    cimbrapp = await obtenerRecorridosCimbrapp();
  } catch (err) {
    errorCimbrapp = `No pude leer la lista de recorridos de CIMBRAPP (${err.message}).`;
  }
  const actualId = cimbrapp && cimbrapp.actual ? cimbrapp.actual.id : null;
  const lista = new Map();
  for (const d of (cimbrapp ? cimbrapp.disponibles : [])) lista.set(d.id, { id: d.id, nombre: d.nombre, enCimbrapp: true });
  if (cimbrapp && cimbrapp.actual) lista.set(actualId, { id: actualId, nombre: cimbrapp.actual.nombre, enCimbrapp: true });
  for (const e of locales) if (!lista.has(e.id)) lista.set(e.id, { id: e.id, nombre: e.nombre, enCimbrapp: false });
  const escenarios = [...lista.values()]
    .map((e) => ({ ...e, titulo: e.nombre, nombrePropuesta: e.nombre, configurado: existeEscenario(e.id), actual: e.id === actualId }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  res.json({ escenarios, actualId, errorCimbrapp });
});

// Crear la configuración de un recorrido de CIMBRAPP que todavía no tiene (los recorridos se crean en CIMBRAPP).
// body: { id, nombre, copiarDe } — id = el de CIMBRAPP; copiarDe = id de otro recorrido configurado, o null para empezar vacío
app.post('/api/escenarios', async (req, res) => {
  const { id = null, nombre, copiarDe = null } = req.body || {};
  try {
    if (!id) return res.status(400).json({ error: 'Falta el id del recorrido. Los recorridos nuevos se crean en CIMBRAPP.' });
    const { actual, disponibles } = await obtenerRecorridosCimbrapp();
    const d = disponibles.find((x) => x.id === String(id));
    const n = d ? d.nombre : String(nombre || '').trim();
    if (actual && actual.id === String(id)) {
      return res.status(400).json({ error: `"${n}" es el recorrido actual de CIMBRAPP (el que se está usando ahora): no se puede trabajar sobre él.` });
    }
    if (!d) return res.status(400).json({ error: 'Ese recorrido no está en la lista de CIMBRAPP.' });
    const e = crearEscenario({ id, nombre: n, copiarDe });
    res.json({ ok: true, id: e.id, nombre: e.titulo });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Carpeta de resultados (output/<id>); CARPETA_SALIDA permite apuntar a otra para probar
const carpetaSalida = (id) => path.join(process.env.CARPETA_SALIDA || path.join(__dirname, 'output'), String(id));

// Reglas del escenario + cómo quedan las ventanas de cada jornada (para mostrarlas en el front)
app.get('/api/escenarios/:id/reglas', (req, res) => {
  if (!existeEscenario(req.params.id)) return res.status(404).json({ error: 'Escenario inexistente' });
  const reglas = leerReglas(req.params.id);
  const errores = validarReglas(reglas);
  res.json({ reglas, errores, ventanas: errores.length ? [] : resumenCategorias(construirCategorias(reglas)) });
});

app.put('/api/escenarios/:id/reglas', (req, res) => {
  if (!existeEscenario(req.params.id)) return res.status(404).json({ error: 'Escenario inexistente' });
  const errores = validarReglas(req.body);
  if (errores.length) return res.status(400).json({ errores });
  guardarReglas(req.params.id, req.body);
  res.json({ ok: true, ventanas: resumenCategorias(construirCategorias(req.body)) });
});

// Escenario activo = el que arma node index.js
app.get('/api/escenario-activo', (req, res) => {
  res.json({ id: leerEscenarioActivo() });
});

app.put('/api/escenario-activo', (req, res) => {
  try {
    guardarEscenarioActivo(String((req.body || {}).id));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Lista simplificada de personas activas, para pintar la tabla del front.
// Filtra inactivos/bajas igual que el modelo del solver, para no mostrar
// gente a la que no le vas a poder configurar nada de todos modos.
app.get('/api/personas', async (req, res) => {
  try {
    const personas = await obtenerPersonas();
    const simplificadas = personas
      .filter((p) => p.inactivo !== true && (p.baja === null || p.baja === undefined))
      .map((p) => ({
        id: p.id,
        nombre: `${p.lastName || ''} ${p.firstName || ''}`.trim(),
        jornada: p.jornada || '',
        dependencia_real: p.dependencia_real || '',
        direcciones: (p.direcciones || []).map((d, i) => ({
          indice: i,
          etiqueta: d.description || `Dirección ${i + 1}`,
          tieneCoordenadas: typeof d.latitude === 'number' && typeof d.longitude === 'number',
        })),
      }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    res.json(simplificadas);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Resultado del último `node index.js` de ese escenario: resumen + avisos (quién quedó afuera, etc.)
app.get('/api/escenarios/:id/ultimo-armado', (req, res) => {
  const id = req.params.id;
  if (!existeEscenario(id)) return res.status(404).json({ error: 'Escenario inexistente' });
  const dir = carpetaSalida(id);
  const leer = (archivo) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, archivo), 'utf8')); } catch { return null; }
  };
  const revision = leer('recorridos_revision.json');
  if (!revision) return res.json({ hay: false });
  let fecha = null;
  try { fecha = fs.statSync(path.join(dir, 'recorridos_revision.json')).mtime.toISOString(); } catch { /* sin fecha */ }
  const resumen = leer('ultimo_armado.json');
  // si el resumen es de otro armado (más viejo que la revisión), no se usa
  const vigente = resumen && fecha && Math.abs(new Date(resumen.fecha) - new Date(fecha)) < 10 * 60 * 1000 ? resumen : null;
  res.json({ hay: true, fecha, resumen: vigente, revisar: revision.revisar || {} });
});

// ---- Armado desde el front: corre node index.js (el mismo proceso de siempre) y guarda su salida ----
// Uno a la vez. index.js arma el recorrido ACTIVO y sube la propuesta a CIMBRAPP.
const MAX_LINEAS = 3000;
let armado = null; // { corriendo, escenario, inicio, fin, codigo, lineas }

app.post('/api/armado', (req, res) => {
  if (armado && armado.corriendo) return res.status(409).json({ error: 'Ya hay un armado en curso' });
  const id = String((req.body || {}).id);
  const activo = leerEscenarioActivo();
  if (id !== String(activo)) return res.status(409).json({ error: `El recorrido activo es "${activo}", no "${id}". Recargá la página.` });
  const modo = ['TODO', 'INGRESOS', 'EGRESOS'].includes((req.body || {}).modo) ? req.body.modo : 'TODO';
  const actual = { corriendo: true, escenario: id, modo, inicio: new Date().toISOString(), fin: null, codigo: null, lineas: [] };
  armado = actual;
  const agregar = (texto) => {
    for (const l of texto.split(/\r?\n/)) {
      if (l.trim() === '') continue;
      actual.lineas.push(l);
      if (actual.lineas.length > MAX_LINEAS) actual.lineas.splice(0, actual.lineas.length - MAX_LINEAS);
    }
  };
  let resto = { out: '', err: '' };
  const leer = (canal) => (buf) => {
    const t = resto[canal] + buf.toString('utf8');
    const corte = t.lastIndexOf('\n');
    if (corte < 0) { resto[canal] = t; return; }
    agregar(t.slice(0, corte));
    resto[canal] = t.slice(corte + 1);
  };
  // más memoria que la que Node usa por defecto (~2 GB): los armados grandes la necesitan
  const hijo = spawn(process.execPath, ['--max-old-space-size=6144', path.join(__dirname, 'index.js')], { cwd: __dirname, env: { ...process.env, MODO_ARMADO: modo } });
  hijo.stdout.on('data', leer('out'));
  hijo.stderr.on('data', leer('err'));
  const terminar = (codigo, error) => {
    if (!actual.corriendo) return;
    agregar(resto.out + '\n' + resto.err);
    if (error) agregar(`No se pudo correr el armado: ${error.message}`);
    actual.corriendo = false;
    actual.codigo = codigo;
    actual.fin = new Date().toISOString();
  };
  hijo.on('error', (err) => terminar(-1, err));
  hijo.on('close', (codigo) => terminar(codigo));
  res.json({ ok: true });
});

app.get('/api/armado', (req, res) => {
  if (!armado) return res.json({ hay: false });
  const desde = Math.max(0, Number(req.query.desde) || 0);
  const { lineas, ...resto } = armado;
  res.json({ hay: true, ...resto, total: lineas.length, lineas: lineas.slice(desde) });
});

const armadoEnCurso = (id) => armado && armado.corriendo && String(armado.escenario) === String(id);

/**
 * Sube a CIMBRAPP el último armado guardado, conservando choferes y la marca de actual.
 * Devuelve { ok, status, error }.
 */
async function subirGuardado(id) {
  const dir = carpetaSalida(id);
  let payload;
  try { payload = JSON.parse(fs.readFileSync(path.join(dir, 'recorridos_api_payload.json'), 'utf8')); } catch {
    return { ok: false, status: 404, error: 'No hay ningún armado guardado para subir.' };
  }
  const archivoResumen = path.join(dir, 'ultimo_armado.json');
  let resumen = {};
  try { resumen = JSON.parse(fs.readFileSync(archivoResumen, 'utf8')); } catch { /* sin resumen */ }
  const terminar = (r) => {
    resumen.subida = r.ok ? { estado: 'ok', fecha: new Date().toISOString() } : { estado: 'error', error: r.error };
    fs.writeFileSync(archivoResumen, JSON.stringify(resumen, null, 2));
    return r;
  };
  try {
    await subirConservando(payload, id);
    fs.writeFileSync(path.join(dir, 'recorridos_api_payload.json'), JSON.stringify(payload, null, 2));
    return terminar({ ok: true });
  } catch (err) {
    return terminar({ ok: false, status: 502, error: `No se pudo subir: ${err.message}` });
  }
}

// Sube el último armado guardado (reintento si la subida automática falló). Lo dispara el botón del front.
app.post('/api/escenarios/:id/subir', async (req, res) => {
  const id = req.params.id;
  if (!existeEscenario(id)) return res.status(404).json({ error: 'Escenario inexistente' });
  if (armadoEnCurso(id)) return res.status(409).json({ error: 'Hay un armado en curso de este recorrido: ese ya sube solo al terminar.' });
  const r = await subirGuardado(id);
  if (r.ok) return res.json({ ok: true });
  res.status(r.status || 502).json({ error: r.error });
});

// Pedido escrito con palabras comunes -> indicaciones propuestas (no se guardan acá)
app.post('/api/escenarios/:id/indicaciones/interpretar', async (req, res) => {
  const id = req.params.id;
  if (!existeEscenario(id)) return res.status(404).json({ error: 'Escenario inexistente' });
  const texto = String((req.body || {}).texto || '').trim();
  if (!texto) return res.status(400).json({ error: 'Escribí qué querés que haga' });
  if (texto.length > 4000) return res.status(400).json({ error: 'El pedido es muy largo' });
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: 'Falta la clave de la API de Anthropic: creá el archivo .env en la carpeta del proyecto con la línea ANTHROPIC_API_KEY=... y reiniciá el servidor.' });
  }
  try {
    const ignorados = leerDato(id, 'ignorados');
    const personas = (await obtenerPersonas())
      .filter((p) => p.inactivo !== true && (p.baja === null || p.baja === undefined) && ignorados[p.id] !== true)
      .map((p) => ({ id: String(p.id), nombre: `${p.lastName || ''} ${p.firstName || ''}`.trim(), jornada: [p.jornada, p.turno].filter(Boolean).join(' ') }));
    let revision = null;
    try { revision = JSON.parse(fs.readFileSync(path.join(carpetaSalida(id), 'recorridos_revision.json'), 'utf8')); } catch { /* sin armado todavía */ }
    const out = await interpretar({
      texto,
      escenario: obtenerEscenario(id),
      reglas: leerReglas(id),
      personas,
      vehiculos: (await cargarVehiculos(id), CONFIG.VEHICULOS.map((v) => v.nombre)),
      revision,
      indicacionesActuales: leerDato(id, 'indicaciones'),
    });
    res.json(out);
  } catch (err) {
    console.error('interpretar:', err);
    const status = err.status === 401 ? 503 : 500;
    res.status(status).json({ error: err.status === 401 ? 'La clave de la API de Anthropic no es válida (revisá el .env).' : err.message });
  }
});

function validar(req, res) {
  const { id, dato } = req.params;
  if (!existeEscenario(id)) { res.status(404).json({ error: 'El recorrido no tiene configuración' }); return false; }
  if (!TIPOS.includes(dato)) { res.status(404).json({ error: `Dato "${dato}" no existe` }); return false; }
  return true;
}

// Jornada real de cada persona según la propuesta tal como está AHORA en CIMBRAPP (con los cambios
// hechos allá): llega al CET (ingreso + duración), sale del CET (egreso) y cuánto se queda, comparado
// con lo que piden las reglas de su jornada.
/**
 * Horario aproximado en que cada persona sube en su casa (ingreso) y en que la dejan (egreso), según la
 * propuesta de CIMBRAPP. CIMBRAPP solo guarda la hora de salida y la duración de cada recorrido: las
 * paradas se calculan con el orden de CIMBRAPP y los tiempos de manejo (los mismos que usa el armado).
 *  - Ingreso: hacia atrás desde la llegada al CET (hora + duración), así incluye esperas o duraciones
 *    cambiadas a mano allá.
 *  - Egreso: hacia adelante desde la salida del CET.
 * Devuelve Map personaId -> { recoge, deja } (minutos desde las 00:00).
 */
async function horariosEnCasa(remoto, crudas) {
  const porId = new Map(crudas.map((p) => [String(p.id), p]));
  const aMin = (hh) => { const [h, m] = String(hh).split(':').map(Number); return h * 60 + m; };
  const puntos = [];
  const indice = new Map();
  const punto = (d) => {
    const k = `${d.latitude.toFixed(5)},${d.longitude.toFixed(5)}`;
    if (!indice.has(k)) { indice.set(k, puntos.length); puntos.push({ latitude: d.latitude, longitude: d.longitude }); }
    return indice.get(k);
  };
  const rutas = [];
  for (const porHora of Object.values(remoto.recorridos || {})) {
    for (const [hh, entradas] of Object.entries(porHora || {})) {
      for (const sentido of ['entra', 'sale']) {
        const ent = (entradas || []).filter((x) => x.inOrOut === sentido);
        if (!ent.length) continue;
        const paradas = [];
        for (const x of ent) {
          const p = porId.get(String(x.userID));
          const d = p && p.direcciones && p.direcciones[Number(x.direccionesIndex) || 0];
          if (d && typeof d.latitude === 'number' && typeof d.longitude === 'number') paradas.push({ pid: String(x.userID), k: punto(d) });
        }
        if (paradas.length) rutas.push({ entra: sentido === 'entra', inicio: aMin(hh), duracion: Number(ent[0].duracion) || null, paradas });
      }
    }
  }
  const res = new Map();
  if (!puntos.length) return res;
  const t = await obtenerMatrizTiempos([...puntos, CONFIG.CET]);
  const cet = puntos.length;
  const lugar = agruparCasas(puntos);
  const P = CONFIG.SEGUNDOS_POR_PARADA / 60;
  for (const r of rutas) {
    const ks = r.paradas.map((x) => x.k);
    const rel = [0]; // minutos desde la primera parada hasta cada una (misma casa = una sola parada)
    for (let i = 1; i < ks.length; i++) rel.push(rel[i - 1] + (lugar[ks[i]] !== lugar[ks[i - 1]] ? P : 0) + t[ks[i - 1]][ks[i]]);
    const ultima = ks.length - 1;
    const hastaCet = rel[ultima] + P + t[ks[ultima]][cet]; // de la primera parada al CET
    r.paradas.forEach((x, i) => {
      const h = res.get(x.pid) || {};
      if (r.entra) {
        const llegaCet = r.duracion ? r.inicio + r.duracion : r.inicio + t[cet][ks[0]] + hastaCet;
        h.recoge = Math.round(llegaCet - (hastaCet - rel[i]));
      } else {
        h.deja = Math.round(r.inicio + t[cet][ks[0]] + rel[i]);
      }
      res.set(x.pid, h);
    });
  }
  return res;
}

/** Gravedad de una jornada fuera de las reglas, según los minutos que se pasa (o le faltan) */
// más corta: amarillo / naranja / rojo; más larga: celeste / azul / violeta
const SEMAFORO = {
  CORTA: [{ hasta: 30, color: 'amarillo' }, { hasta: 60, color: 'naranja' }, { hasta: Infinity, color: 'rojo' }],
  LARGA: [{ hasta: 30, color: 'celeste' }, { hasta: 60, color: 'azul' }, { hasta: Infinity, color: 'violeta' }],
};
const semaforoJornada = (estado, desvio) => (SEMAFORO[estado] && desvio > 1e-9 ? SEMAFORO[estado].find((s) => desvio <= s.hasta + 1e-9).color : null);

async function calcularJornadas(id, { horariosCasa = false } = {}) {
  const escenario = obtenerEscenario(id);
  aplicarEscenario(escenario, leerReglas(id));
  let remoto;
  let crudas;
  try {
    [remoto, crudas] = await Promise.all([obtenerPropuesta(id), obtenerPersonas()]);
  } catch (err) {
    throw Object.assign(new Error(`No pude leer CIMBRAPP: ${err.message}`), { status: 502 });
  }
  if (!remoto) return { hay: false, nombrePropuesta: escenario.nombrePropuesta, titulo: escenario.titulo };
  const ignorados = leerDato(id, 'ignorados');
  const modelo = construirModelo(crudas.filter((p) => ignorados[p.id] !== true), leerDato(id, 'preferencias'), leerDato(id, 'interjurisdiccional'), leerDato(id, 'direcciones'));
  const porId = new Map(modelo.personas.map((p) => [String(p.personaId), p]));
  const nombreApi = new Map(crudas.map((p) => [String(p.id), `${p.lastName || ''} ${p.firstName || ''}`.trim()]));
  const aMin = (hh) => { const [h, m] = String(hh).split(':').map(Number); return h * 60 + m; };
  const llega = new Map();
  const sale = new Map();
  const nombreRemoto = new Map();
  for (const [v, porHora] of Object.entries(remoto.recorridos || {})) {
    for (const [hh, entradas] of Object.entries(porHora || {})) {
      for (const x of entradas || []) {
        const pid = String(x.userID);
        nombreRemoto.set(pid, x.text);
        if (x.inOrOut === 'entra') llega.set(pid, { min: aMin(hh) + (Number(x.duracion) || 0), vehiculo: v, hora: hh });
        else sale.set(pid, { min: aMin(hh), vehiculo: v, hora: hh });
      }
    }
  }
  let enCasa = new Map();
  let avisoHorarios = null;
  if (horariosCasa) {
    try { enCasa = await horariosEnCasa(remoto, crudas); } catch (err) { avisoHorarios = `No pude calcular los horarios en casa: ${err.message}`; }
  }
  const ids = new Set([...llega.keys(), ...sale.keys(), ...modelo.personas.map((p) => String(p.personaId))]);
  const personas = [...ids].map((pid) => {
    const p = porId.get(pid);
    const l = llega.get(pid);
    const s = sale.get(pid);
    const out = {
      nombre: (p && p.nombre) || nombreRemoto.get(pid) || nombreApi.get(pid) || pid,
      categoria: p ? p.categoria : null,
      llega: l ? l.min : null,
      sale: s ? s.min : null,
      ingreso: l ? `${l.hora} ${l.vehiculo}` : null,
      egreso: s ? `${s.hora} ${s.vehiculo}` : null,
      jornada: l && s ? jornadaDe(l.min, s.min) : null, // desde la apertura si llegó antes
      cuentaDesde: l && l.min < CONFIG.APERTURA ? CONFIG.APERTURA : null,
      recogeCasa: l && enCasa.has(pid) && enCasa.get(pid).recoge != null ? enCasa.get(pid).recoge : null,
      llegaCasa: s && enCasa.has(pid) && enCasa.get(pid).deja != null ? enCasa.get(pid).deja : null,
      objetivo: p ? p.estadia.objetivo : null,
      min: p ? (p.estadia.minRegla ?? p.estadia.min) : null,
      max: p ? (p.estadia.maxRegla ?? p.estadia.max) : null,
    };
    if (!p) out.estado = 'NO_CUENTA';
    else if (!l && !s) out.estado = 'SIN_RECORRIDO';
    else if (!l) out.estado = 'SIN_INGRESO';
    else if (!s) out.estado = 'SIN_EGRESO';
    else if (out.jornada < out.min - 1e-9) out.estado = 'CORTA';
    else if (out.jornada > out.max + 1e-9) out.estado = 'LARGA';
    else out.estado = 'OK';
    // semáforo: cuántos minutos se sale de lo que permiten las reglas
    out.desvio = out.estado === 'CORTA' ? out.min - out.jornada : out.estado === 'LARGA' ? out.jornada - out.max : 0;
    out.semaforo = semaforoJornada(out.estado, out.desvio);
    return out;
  }).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  // quienes están en CIMBRAPP pero no entran al armado (destildadas en "Contar", o les falta un dato)
  const noCuentan = [
    ...crudas.filter((p) => ignorados[p.id] === true).map((p) => ({ nombre: nombreApi.get(String(p.id)), motivo: 'destildada en "Contar" para este recorrido' })),
    ...modelo.descartadas.map((d) => ({ nombre: d.nombre, motivo: d.motivo })),
  ].sort((x, y) => String(x.nombre).localeCompare(String(y.nombre), 'es'));
  return { hay: true, nombrePropuesta: escenario.nombrePropuesta, titulo: escenario.titulo, personas, noCuentan, avisoHorarios };
}

app.get('/api/escenarios/:id/jornadas', async (req, res) => {
  const id = req.params.id;
  if (!existeEscenario(id)) return res.status(404).json({ error: 'Escenario inexistente' });
  try {
    res.json(await calcularJornadas(id));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Lo mismo, como documento de Word para descargar
app.get('/api/escenarios/:id/jornadas.docx', async (req, res) => {
  const id = req.params.id;
  if (!existeEscenario(id)) return res.status(404).send('Escenario inexistente');
  let d;
  try {
    d = await calcularJornadas(id, { horariosCasa: true });
  } catch (err) {
    return res.status(err.status || 500).send(err.message);
  }
  if (!d.hay) return res.status(404).send(`La propuesta "${d.nombrePropuesta}" todavía no está en CIMBRAPP.`);
  const buf = informeJornadas(d);
  const fecha = new Date().toISOString().slice(0, 10);
  const nombre = `Jornadas ${d.titulo || id} ${fecha}.docx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  res.setHeader('Content-Disposition', `attachment; filename="jornadas-${id}-${fecha}.docx"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
  res.send(buf);
});

app.get('/api/escenarios/:id/:dato', (req, res) => {
  if (!validar(req, res)) return;
  res.json(leerDato(req.params.id, req.params.dato));
});

app.put('/api/escenarios/:id/:dato', (req, res) => {
  if (!validar(req, res)) return;
  try {
    guardarDato(req.params.id, req.params.dato, req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Servidor de preferencias en http://localhost:${PORT}`);
}).on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`
Ya hay otro servidor usando el puerto ${PORT} (quizás uno que quedó abierto). Cerralo y volvé a abrir este.
`);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
});
