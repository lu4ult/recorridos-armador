// index.js
// Uso:
//   node index.js   -> trae, resuelve y sube, todo en un solo paso
//
// Las preferencias puntuales de familias se cargan solas desde
// data/preferencias.js (o data/preferencias.example.js si el primero no
// existe todavía) — no hace falta pasar nada por consola.
//
// Todo el proceso en una corrida:
//   1) GET  /api/concurrents   -> trae las personas
//   2) resolver()              -> arma los recorridos (ver solver.js)
//   3) PUT  /api/recorridos    -> sube la propuesta ("Propuesta Claude")
// También guarda una copia local en output/ por si querés revisarla o
// comparar corridas.

const fs = require('fs');
const path = require('path');
const { CONFIG, resolver, exportarParaApi, obtenerPersonas, subirPropuesta } = require('./solver');

function cargarPreferencias() {
  // data/preferencias.json es lo que escribe el front de preferencias
  // (server.js) — es la fuente de verdad si ya la usaste. Si no existe
  // todavía, cae a data/preferencias.js, y de ahí al .example.js; si
  // tampoco, sigue sin preferencias en vez de romper.
  const json = path.join(__dirname, 'data', 'preferencias.json');
  if (fs.existsSync(json)) return JSON.parse(fs.readFileSync(json, 'utf8'));

  const candidatos = [
    path.join(__dirname, 'data', 'preferencias.js'),
    path.join(__dirname, 'data', 'preferencias.example.js'),
  ];
  for (const candidato of candidatos) {
    if (fs.existsSync(candidato)) return require(candidato);
  }
  return {};
}

function cargarInterjurisdiccional() {
  // esInterjurisdiccional NO viene en la ficha de CIMBRAPP — es una key
  // que agregamos nosotros por afuera, editable desde el front de
  // server.js. Se persiste en data/interjurisdiccional.json como
  // { personaId: true, ... } (solo se listan los que SÍ lo son).
  const json = path.join(__dirname, 'data', 'interjurisdiccional.json');
  if (fs.existsSync(json)) return JSON.parse(fs.readFileSync(json, 'utf8'));
  return {};
}

function cargarIgnorados() {
  // data/ignorados.json lo escribe el front (checkbox "Contar" destildado):
  // { personaId: true, ... }. Esa gente no entra al armado de recorridos.
  const json = path.join(__dirname, 'data', 'ignorados.json');
  if (fs.existsSync(json)) return JSON.parse(fs.readFileSync(json, 'utf8'));
  return {};
}

async function main() {
  const preferenciasPorPersona = cargarPreferencias();
  const interjurisdiccionalPorPersona = cargarInterjurisdiccional();

  console.log('Trayendo personas desde /api/concurrents...');
  const todas = await obtenerPersonas();
  const ignorados = cargarIgnorados();
  const personas = todas.filter((p) => ignorados[p.id] !== true);
  console.log(`Recibidas ${todas.length} personas (${todas.length - personas.length} ignoradas desde el front).`);

  const { rutasFinales, paraRevision, debug } = resolver(personas, {
    preferenciasPorPersona,
    interjurisdiccionalPorPersona,
    iteracionesLocalSearch: 1500,
  });

  console.log('\n--- Resumen ---');
  console.log(`Personas procesadas (ingreso+egreso): ${debug.totalPersonasProcesadas}`);
  console.log(`Descartadas (inactivo/baja/jornada no contemplada/sin dirección): ${debug.totalDescartadas}`);
  console.log(`Con dependencia_real dudosa (revisar a mano): ${debug.totalDependenciaDudosa}`);
  console.log(`Advertencias (ej. interjurisdiccional sin vehículo posible): ${debug.totalAdvertencias}`);
  console.log(`Recorridos generados en total: ${debug.totalRecorridos}`);
  console.log(`Costo solución greedy inicial: ${debug.costoGreedy.toFixed(1)}`);
  console.log(`Costo solución final (post búsqueda local): ${debug.costoFinal.toFixed(1)}`);

  if (paraRevision.revisar.descartadas.length > 0) {
    console.log('\n--- Descartadas ---');
    for (const d of paraRevision.revisar.descartadas) console.log(`  ${d.nombre} (${d.id}): ${d.motivo}`);
  }
  if (paraRevision.revisar.dependenciaDudosa.length > 0) {
    console.log('\n--- dependencia_real dudosa ---');
    for (const d of paraRevision.revisar.dependenciaDudosa) {
      console.log(`  ${d.nombre} (${d.id}): valor original = "${d.valorOriginal}" -> se asumió SIN DEPENDENCIA`);
    }
  }
  if (paraRevision.revisar.advertencias.length > 0) {
    console.log('\n--- Advertencias ---');
    for (const a of paraRevision.revisar.advertencias) {
      console.log(`  [${a.tipo}] ${a.personas.join(', ')}: ${a.detalle}`);
    }
  }

  const outDir = path.join(__dirname, 'output');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir);
  fs.writeFileSync(path.join(outDir, 'recorridos_revision.json'), JSON.stringify(paraRevision, null, 2));

  const apiPayload = exportarParaApi(rutasFinales, { nombrePropuesta: CONFIG.NOMBRE_PROPUESTA, tenant: CONFIG.TENANT, actual: false });
  fs.writeFileSync(path.join(outDir, 'recorridos_api_payload.json'), JSON.stringify(apiPayload, null, 2));
  console.log(`\nCopia local guardada en ${path.relative(__dirname, outDir)}/`);

  console.log(`\nSubiendo propuesta "${CONFIG.NOMBRE_PROPUESTA}" a /api/recorridos...`);
  const respuesta = await subirPropuesta(apiPayload);
  console.log('Listo ->', respuesta);
}

main().catch((err) => {
  console.error('\nFalló el proceso:', err.message);
  process.exit(1);
});