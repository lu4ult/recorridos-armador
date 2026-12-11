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
//   POST /api/armado  { id }                 -> corre node index.js (arma Y SUBE el recorrido activo) en segundo plano
//   GET  /api/armado?desde=N                 -> estado del armado en curso o el último: { corriendo, escenario, inicio,
//                                               fin, codigo, lineas (desde la N), total }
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
const { obtenerPersonas, CONFIG } = require('./solver');
const { interpretar } = require('./indicaciones');
const { ESCENARIOS, validarReglas, construirCategorias, resumenCategorias } = require('./escenarios');
const { TIPOS, leerDato, guardarDato, leerReglas, guardarReglas, leerEscenarioActivo, guardarEscenarioActivo } = require('./datosEscenario');

const PORT = process.env.PORT || 3800;

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/escenarios', (req, res) => {
  res.json(Object.entries(ESCENARIOS).map(([id, e]) => ({ id, titulo: e.titulo, nombrePropuesta: e.nombrePropuesta })));
});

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
  const dir = path.join(__dirname, 'output', id);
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
  const actual = { corriendo: true, escenario: id, inicio: new Date().toISOString(), fin: null, codigo: null, lineas: [] };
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
  const hijo = spawn(process.execPath, [path.join(__dirname, 'index.js')], { cwd: __dirname, env: process.env });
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
    try { revision = JSON.parse(fs.readFileSync(path.join(__dirname, 'output', id, 'recorridos_revision.json'), 'utf8')); } catch { /* sin armado todavía */ }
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
