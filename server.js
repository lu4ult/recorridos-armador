// server.js
// Servidor chico para configurar los requerimientos de cada escenario (2027,
// colonia...) desde un front simple, en vez de editar JSON a mano. Sirve una
// página estática (public/index.html) y estos endpoints:
//
//   GET  /api/escenarios                     -> lista de escenarios (escenarios.js)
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
//   POST /api/escenarios/:id/ajustes/probar  { texto } -> Claude traduce el ajuste puntual y se prueba sobre el último
//                                               armado (NO se guarda): { entendi, pregunta, ajustes, cambios, avisos, errores }
//   POST /api/escenarios/:id/ajustes/confirmar      -> guarda el último ajuste probado y lo sube a CIMBRAPP
//   POST /api/escenarios/:id/subir                  -> vuelve a subir el último armado guardado (si la subida falló)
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
const { obtenerPersonas, subirConservando, obtenerPropuesta, construirModelo, aplicarEscenario, CONFIG } = require('./solver');
const { interpretar } = require('./indicaciones');
const ajustes = require('./ajustes');
const { informeJornadas } = require('./informeWord');
const { ESCENARIOS, obtenerEscenario, validarReglas, construirCategorias, resumenCategorias } = require('./escenarios');
const { TIPOS, leerDato, guardarDato, leerReglas, guardarReglas, leerEscenarioActivo, guardarEscenarioActivo } = require('./datosEscenario');

const PORT = process.env.PORT || 3800;

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/escenarios', (req, res) => {
  res.json(Object.entries(ESCENARIOS).map(([id, e]) => ({ id, titulo: e.titulo, nombrePropuesta: e.nombrePropuesta })));
});

// Carpeta de resultados (output/<id>); CARPETA_SALIDA permite apuntar a otra para probar
const carpetaSalida = (id) => path.join(process.env.CARPETA_SALIDA || path.join(__dirname, 'output'), String(id));
const existeEscenario = (id) => Object.prototype.hasOwnProperty.call(ESCENARIOS, id);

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
  const base = leer('rutas.json');
  res.json({ hay: true, fecha, resumen: vigente, revisar: revision.revisar || {}, ajustable: !!base, ajustes: (base && base.ajustes) || [] });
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

// ---- Ajustes puntuales sobre el último armado (ver ajustes.js) ----
const ajustesPendientes = {}; // id -> { texto, probado, version }
const versionArmado = (id) => {
  try { return fs.statSync(path.join(carpetaSalida(id), 'rutas.json')).mtimeMs; } catch { return null; }
};
const armadoEnCurso = (id) => armado && armado.corriendo && String(armado.escenario) === String(id);
const errorClaude = (res, err) => {
  if (err && (err.status === 401 || /api[_ -]?key|authentication/i.test(err.message || ''))) return res.status(503).json({ error: 'La clave de la API de Anthropic no es válida o falta (archivo .env).' });
  return res.status(500).json({ error: err.message });
};

app.post('/api/escenarios/:id/ajustes/probar', async (req, res) => {
  const id = req.params.id;
  if (!existeEscenario(id)) return res.status(404).json({ error: 'Escenario inexistente' });
  if (armadoEnCurso(id)) return res.status(409).json({ error: 'Hay un armado en curso de este recorrido: esperá a que termine.' });
  const texto = String((req.body || {}).texto || '').trim();
  if (!texto) return res.status(400).json({ error: 'Escribí qué querés cambiar' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'Falta la clave de la API de Anthropic (archivo .env).' });
  delete ajustesPendientes[id];
  let interpretado;
  try {
    interpretado = await ajustes.interpretarAjuste(id, texto);
  } catch (err) {
    return errorClaude(res, err);
  }
  const { entendi, pregunta } = interpretado;
  const lista = interpretado.ajustes || [];
  const legibles = lista.map((a) => a.legible);
  if (pregunta || !lista.length) return res.json({ entendi, pregunta, ajustes: legibles, cambios: [], avisos: [], errores: [], guardable: false });
  try {
    const version = versionArmado(id);
    const probado = await ajustes.probar(id, lista);
    if (probado.guardable) ajustesPendientes[id] = { texto, probado, version };
    res.json({ entendi, pregunta: null, ajustes: legibles, cambios: probado.cambios, avisos: probado.avisos, errores: probado.errores, guardable: probado.guardable });
  } catch (err) {
    res.json({ entendi, pregunta: null, ajustes: legibles, cambios: [], avisos: [], errores: [err.message], guardable: false });
  }
});

// Guarda el ajuste probado y lo sube enseguida a CIMBRAPP
app.post('/api/escenarios/:id/ajustes/confirmar', async (req, res) => {
  const id = req.params.id;
  const p = ajustesPendientes[id];
  if (!p) return res.status(409).json({ error: 'No hay ningún ajuste probado para guardar. Volvé a probarlo.' });
  if (armadoEnCurso(id) || versionArmado(id) !== p.version) {
    delete ajustesPendientes[id];
    return res.status(409).json({ error: 'El armado cambió desde que probaste el ajuste. Volvé a probarlo.' });
  }
  // si en CIMBRAPP cambió algo desde que se probó, el ajuste partió de una versión vieja: no se guarda
  const remotoProbado = p.probado.T && p.probado.T.remoto;
  if (remotoProbado) {
    try {
      const ahora = await obtenerPropuesta(remotoProbado.info && remotoProbado.info.name ? remotoProbado.info.name : CONFIG.NOMBRE_PROPUESTA);
      if (ahora && JSON.stringify(ahora.lastUpdate) !== JSON.stringify(remotoProbado.lastUpdate)) {
        delete ajustesPendientes[id];
        return res.status(409).json({ error: 'La propuesta cambió en CIMBRAPP mientras probabas el ajuste. Volvé a probarlo (va a partir de lo que hay allá ahora).' });
      }
    } catch (err) {
      return res.status(502).json({ error: `No pude chequear la propuesta en CIMBRAPP (${err.message}). No se guardó nada: probá de nuevo.` });
    }
  }
  let resumen;
  try {
    resumen = await ajustes.guardar(id, p.probado, { texto: p.texto, cambios: p.probado.cambios });
    delete ajustesPendientes[id];
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  const subida = await subirGuardado(id);
  res.json({ ok: true, resumen, subida: subida.ok ? { ok: true } : { ok: false, error: subida.error } });
});

/**
 * Sube a CIMBRAPP el último armado guardado (con sus ajustes), conservando choferes y la marca de actual.
 * Si el ajuste se hizo sobre la propuesta de CIMBRAPP y allá cambió después, no la pisa.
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
  let base = null;
  try { base = JSON.parse(fs.readFileSync(path.join(dir, 'rutas.json'), 'utf8')); } catch { /* armado sin ajustes */ }
  if (base && base.remotoLastUpdate) {
    try {
      const remoto = await obtenerPropuesta(payload.info.name);
      if (remoto && JSON.stringify(remoto.lastUpdate) !== JSON.stringify(base.remotoLastUpdate)) {
        return terminar({ ok: false, status: 409, error: 'La propuesta cambió en CIMBRAPP después de tu último ajuste. Para no pisar esos cambios no la subo: volvé a escribir el ajuste (ahora va a partir de lo que hay allá).' });
      }
    } catch (err) {
      return terminar({ ok: false, status: 502, error: `No pude chequear la propuesta en CIMBRAPP antes de subir (${err.message}). Probá de nuevo con "Reintentar subida".` });
    }
  }
  try {
    await subirConservando(payload);
    fs.writeFileSync(path.join(dir, 'recorridos_api_payload.json'), JSON.stringify(payload, null, 2));
    if (base && base.remotoLastUpdate) {
      base.remotoLastUpdate = null; // ya subido: lo de CIMBRAPP es esto
      fs.writeFileSync(path.join(dir, 'rutas.json'), JSON.stringify(base));
    }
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
      escenario: { id, ...ESCENARIOS[id] },
      reglas: leerReglas(id),
      personas,
      vehiculos: CONFIG.VEHICULOS.map((v) => v.nombre),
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
  if (!Object.prototype.hasOwnProperty.call(ESCENARIOS, id)) { res.status(404).json({ error: `Escenario "${id}" no existe` }); return false; }
  if (!TIPOS.includes(dato)) { res.status(404).json({ error: `Dato "${dato}" no existe` }); return false; }
  return true;
}

// Jornada real de cada persona según la propuesta tal como está AHORA en CIMBRAPP (con los cambios
// hechos allá): llega al CET (ingreso + duración), sale del CET (egreso) y cuánto se queda, comparado
// con lo que piden las reglas de su jornada.
async function calcularJornadas(id) {
  const escenario = obtenerEscenario(id);
  aplicarEscenario(escenario, leerReglas(id));
  let remoto;
  let crudas;
  try {
    [remoto, crudas] = await Promise.all([obtenerPropuesta(escenario.nombrePropuesta), obtenerPersonas()]);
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
      jornada: l && s ? s.min - l.min : null,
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
    return out;
  }).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  // quienes están en CIMBRAPP pero no entran al armado (destildadas en "Contar", o les falta un dato)
  const noCuentan = [
    ...crudas.filter((p) => ignorados[p.id] === true).map((p) => ({ nombre: nombreApi.get(String(p.id)), motivo: 'destildada en "Contar" para este recorrido' })),
    ...modelo.descartadas.map((d) => ({ nombre: d.nombre, motivo: d.motivo })),
  ].sort((x, y) => String(x.nombre).localeCompare(String(y.nombre), 'es'));
  return { hay: true, nombrePropuesta: escenario.nombrePropuesta, titulo: escenario.titulo, personas, noCuentan };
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
    d = await calcularJornadas(id);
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
});
