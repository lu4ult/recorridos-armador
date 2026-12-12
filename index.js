// index.js
// Uso:
//   node index.js   -> arma y sube el recorrido ACTIVO (el elegido arriba en el front)
//   MODO_ARMADO=INGRESOS / EGRESOS -> solo ingresos, o solo egresos sobre los ingresos de CIMBRAPP
//   (o el botón "Armar y subir" del front, que corre esto mismo)
//
// Cada recorrido/escenario tiene sus reglas (horario institucional, jornadas) y sus
// requerimientos, en data/escenarios/<id>/, todo elegido y editado desde el front
// (node server.js). Ver escenarios.js para los valores por defecto.
// El activo se guarda en data/escenario_activo.json.
//
// Todo el proceso en una corrida:
//   1) GET  /api/concurrents   -> trae las personas
//   2) resolver()              -> arma los recorridos (ver solver.js)
//   3) PUT  /api/recorridos    -> sube la propuesta del escenario
// También guarda una copia local en output/<escenario>/ por si querés
// revisarla o comparar corridas.

const fs = require('fs');
const path = require('path');
const verificar = require('./verificar');
const { obtenerEscenario, resumenCategorias } = require('./escenarios');
const { leerDato, leerReglas, leerEscenarioActivo } = require('./datosEscenario');
const { CONFIG, aplicarEscenario, resolver, exportarParaApi, exportarParaRevision, obtenerPersonas, obtenerPropuesta, subirConservando } = require('./solver');
const { describir } = require('./indicaciones');
const { guardarBase } = require('./ajustes');

async function main() {
  const escenario = obtenerEscenario(leerEscenarioActivo());
  const reglas = leerReglas(escenario.id);
  aplicarEscenario(escenario, reglas);
  console.log(`Recorrido activo (elegido en el front): ${escenario.titulo} -> "${escenario.nombrePropuesta}"`);
  console.log(`  Horario institucional ${reglas.apertura} a ${reglas.cierre}; ${reglas.turnosSimples ? 'simple en turno mañana/tarde' : 'turno único'}`);
  for (const c of resumenCategorias(CONFIG.CATEGORIAS)) {
    console.log(`  ${c.categoria.padEnd(14)} llega ${c.llegada}, sale ${c.salida}, jornada ${c.estadia}`);
  }

  const preferenciasPorPersona = leerDato(escenario.id, 'preferencias');
  const interjurisdiccionalPorPersona = leerDato(escenario.id, 'interjurisdiccional');
  const direccionesElegidas = leerDato(escenario.id, 'direcciones');
  const ignorados = leerDato(escenario.id, 'ignorados');
  const indicaciones = leerDato(escenario.id, 'indicaciones');

  console.log('\nTrayendo personas desde /api/concurrents...');
  const todas = await obtenerPersonas();
  const personas = todas.filter((p) => ignorados[p.id] !== true);
  console.log(`Recibidas ${todas.length} personas (${todas.length - personas.length} sin contar en este escenario).`);
  const activas = Object.values(indicaciones).filter((i) => i.activa !== false);
  if (activas.length) {
    const nombrePorId = Object.fromEntries(todas.map((p) => [String(p.id), `${p.lastName || ''} ${p.firstName || ''}`.trim()]));
    console.log(`Indicaciones guardadas (${activas.length}):`);
    for (const i of activas) console.log(`  - ${describir(i, nombrePorId)}`);
  }

  // Qué se arma (lo elige el front): TODO, INGRESOS (solo ingresos) o EGRESOS (solo egresos, sobre los
  // ingresos que ya están en CIMBRAPP, que no se tocan)
  const modo = ['INGRESOS', 'EGRESOS'].includes(process.env.MODO_ARMADO) ? process.env.MODO_ARMADO : 'TODO';
  let remoto = null;
  if (modo === 'EGRESOS') {
    console.log('\nModo SOLO EGRESOS: trayendo los ingresos de la propuesta en CIMBRAPP...');
    remoto = await obtenerPropuesta(CONFIG.NOMBRE_PROPUESTA);
    const hayIngresos = remoto && Object.values(remoto.recorridos || {}).some((h) => Object.values(h || {}).some((l) => (l || []).some((x) => x.inOrOut === 'entra')));
    if (!hayIngresos) throw new Error(`La propuesta "${CONFIG.NOMBRE_PROPUESTA}" no tiene ingresos en CIMBRAPP: armá primero los ingresos (o todo).`);
  } else if (modo === 'INGRESOS') {
    console.log('\nModo SOLO INGRESOS: se arma todo (para que a cada uno le cierre la jornada) pero se suben solo los ingresos.');
  }

  console.log('Optimizando (puede tardar hasta un par de minutos)...');
  const resultado = await resolver(personas, {
    preferenciasPorPersona,
    interjurisdiccionalPorPersona,
    direccionesElegidas,
    indicaciones,
    ingresosFijos: remoto ? remoto.recorridos : null,
    log: (m) => console.log('  ' + m),
  });
  const { debug, personas: modelo } = resultado;
  const armadoCompleto = resultado.rutasFinales;
  let { rutasFinales, paraRevision } = resultado;
  if (modo === 'INGRESOS') {
    // se armó todo para que las jornadas cierren, pero se guarda y se sube solo el ingreso
    rutasFinales = armadoCompleto.filter((r) => r.tipo === 'INGRESO');
    paraRevision = exportarParaRevision(rutasFinales, paraRevision.revisar);
  }

  console.log('\n--- Resumen ---');
  console.log(`Personas procesadas (ingreso+egreso): ${debug.totalPersonasProcesadas}`);
  console.log(`Descartadas (inactivo/baja/jornada no contemplada/sin dirección): ${debug.totalDescartadas}`);
  console.log(`Con dependencia_real dudosa (revisar a mano): ${debug.totalDependenciaDudosa}`);
  console.log(`Advertencias (ej. interjurisdiccional sin vehículo posible): ${debug.totalAdvertencias}`);
  console.log(`Recorridos generados en total: ${debug.totalRecorridos}`);
  console.log(`Solver: ${debug.estado} en ${debug.segundos.toFixed(1)}s, costo ${debug.objetivo.toFixed(1)}`);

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
  console.log('\n--- Preferencias aplicadas (lo que el programa leyó) ---');
  if (paraRevision.revisar.preferenciasAplicadas.length === 0) console.log('  (ninguna: no se leyó ninguna preferencia)');
  for (const t of paraRevision.revisar.preferenciasAplicadas) console.log(`  ${t}`);
  if (paraRevision.revisar.chequeoPreferencias.length > 0) {
    console.log('\n--- Chequeo de preferencias en los recorridos armados ---');
    for (const t of paraRevision.revisar.chequeoPreferencias) console.log(`  ${t}`);
  }

  if (paraRevision.revisar.advertencias.length > 0) {
    console.log('\n--- Advertencias ---');
    for (const a of paraRevision.revisar.advertencias) {
      console.log(`  [${a.tipo}] ${a.personas.join(', ')}: ${a.detalle}`);
    }
  }

  const outDir = path.join(__dirname, 'output', escenario.id);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'recorridos_revision.json'), JSON.stringify(paraRevision, null, 2));
  guardarBase(escenario.id, { personas: modelo, rutasFinales }); // para los ajustes puntuales desde el front

  const apiPayload = exportarParaApi(rutasFinales, { nombrePropuesta: CONFIG.NOMBRE_PROPUESTA, tenant: CONFIG.TENANT, actual: false });
  if (modo === 'EGRESOS') {
    // los ingresos se suben exactamente como están en CIMBRAPP (orden, direcciones, duración)
    for (const [v, porHora] of Object.entries(remoto.recorridos || {})) {
      for (const [hh, entradas] of Object.entries(porHora || {})) {
        const ent = (entradas || []).filter((x) => x.inOrOut === 'entra');
        apiPayload.recorridos[v] = apiPayload.recorridos[v] || {};
        apiPayload.choferes[v] = apiPayload.choferes[v] || {};
        const propios = (apiPayload.recorridos[v][hh] || []).filter((x) => x.inOrOut !== 'entra');
        apiPayload.recorridos[v][hh] = [...ent, ...propios];
        const ch = remoto.choferes && remoto.choferes[v] && remoto.choferes[v][hh];
        if (!apiPayload.choferes[v][hh]) apiPayload.choferes[v][hh] = ch ? { ...ch } : { chofer: '-', auxiliar: '-', vehicleName: v, time: hh };
        else if (ent.length && ch && ch.duracionCalculada != null) apiPayload.choferes[v][hh].duracionCalculada = ch.duracionCalculada;
      }
    }
  }
  fs.writeFileSync(path.join(outDir, 'recorridos_api_payload.json'), JSON.stringify(apiPayload, null, 2));
  console.log(`\nCopia local guardada en ${path.relative(__dirname, outDir)}/`);

  // Verificación independiente del resultado (recalcula tiempos y reglas)
  console.log('\n--- Verificación independiente ---');
  // (en solo ingresos se verifica el armado entero: los egresos planeados son los que cierran las jornadas)
  const { errores } = await verificar(armadoCompleto);

  // Resumen para el front (panel "Último armado"): se guarda antes de subir y se actualiza con el resultado
  const conIngreso = new Set();
  const conEgreso = new Set();
  for (const r of armadoCompleto) for (const p of r.paradas) (r.tipo === 'INGRESO' ? conIngreso : conEgreso).add(p.personaId);
  const resumen = {
    fecha: new Date().toISOString(),
    modo,
    nombrePropuesta: CONFIG.NOMBRE_PROPUESTA,
    personas: debug.totalPersonasProcesadas,
    cubiertas: [...conIngreso].filter((id) => conEgreso.has(id)).length,
    recorridos: {
      total: rutasFinales.length,
      ingreso: rutasFinales.filter((r) => r.tipo === 'INGRESO').length,
      egreso: rutasFinales.filter((r) => r.tipo === 'EGRESO').length,
    },
    solver: { estado: debug.estado, segundos: Math.round(debug.segundos) },
    indicacionesActivas: activas.length,
    verificacion: errores,
    subida: { estado: 'subiendo' },
  };
  const guardarResumen = () => fs.writeFileSync(path.join(outDir, 'ultimo_armado.json'), JSON.stringify(resumen, null, 2));
  guardarResumen();

  console.log(`\nSubiendo propuesta "${CONFIG.NOMBRE_PROPUESTA}" a /api/recorridos...`);
  try {
    // chofer, auxiliar y "actual" se cargan a mano en CIMBRAPP: el armado nuevo no los borra
    const { respuesta, conservados } = await subirConservando(apiPayload);
    fs.writeFileSync(path.join(outDir, 'recorridos_api_payload.json'), JSON.stringify(apiPayload, null, 2));
    console.log(`Se conservaron de CIMBRAPP chofer/auxiliar en ${conservados} horarios${apiPayload.actual ? ' y la marca de propuesta actual' : ''}.`);
    resumen.subida = { estado: 'ok', fecha: new Date().toISOString() };
    guardarResumen();
    console.log('Listo ->', respuesta);
  } catch (err) {
    resumen.subida = { estado: 'error', error: err.message };
    guardarResumen();
    throw err;
  }
}

main().catch((err) => {
  console.error('\nFalló el proceso:', err.message);
  process.exit(1);
});
