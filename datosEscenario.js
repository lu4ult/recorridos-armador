// datosEscenario.js
// Requerimientos de cada escenario, en data/escenarios/<id>/:
//   reglas.json              horario institucional y jornadas (ver escenarios.js)
//   preferencias.json        { `${personaId}#${indiceDireccion}`: [{ tipo, valor }] }
//   interjurisdiccional.json { `${personaId}#${indiceDireccion}`: true }   (solo los que SÍ)
//   direcciones.json         { personaId: { ingreso: idx, egreso: idx } } (sin dato = la primera)
//   ignorados.json           { personaId: true }                          (solo los que NO cuentan)
//   indicaciones.json        { id: indicacion }  pedidos que el armado respeta siempre (ver indicaciones.js)
// Lo escribe el front (server.js) y lo lee index.js.
// data/tiempos_google.json NO es por escenario: es la caché de tiempos de manejo, compartida.

const fs = require('fs');
const path = require('path');
const { REGLAS_POR_DEFECTO, existeEscenario, listarEscenarios } = require('./escenarios');
const { leerTenantActivo } = require('./tenants');

const TIPOS = ['preferencias', 'interjurisdiccional', 'direcciones', 'ignorados', 'indicaciones'];

function rutaDato(escenarioId, tipo) {
  if (!existeEscenario(escenarioId)) throw new Error(`El recorrido "${escenarioId}" no tiene configuración`);
  if (!TIPOS.includes(tipo)) throw new Error(`Dato "${tipo}" no existe`);
  return path.join(__dirname, 'data', 'escenarios', String(escenarioId), `${tipo}.json`);
}

function leerDato(escenarioId, tipo) {
  const ruta = rutaDato(escenarioId, tipo);
  if (!fs.existsSync(ruta)) return {};
  try {
    return JSON.parse(fs.readFileSync(ruta, 'utf8'));
  } catch {
    return {};
  }
}

function guardarDato(escenarioId, tipo, data) {
  const ruta = rutaDato(escenarioId, tipo);
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, JSON.stringify(data, null, 2));
}

// Reglas del escenario (horario institucional, jornadas...): las guardadas desde el front
// pisan las REGLAS_POR_DEFECTO de escenarios.js.
function leerReglas(escenarioId) {
  const def = REGLAS_POR_DEFECTO;
  const ruta = path.join(__dirname, 'data', 'escenarios', String(escenarioId), 'reglas.json');
  let guardadas = {};
  try { guardadas = JSON.parse(fs.readFileSync(ruta, 'utf8')); } catch { /* sin reglas propias todavía */ }
  return {
    ...def,
    ...guardadas,
    jornadas: {
      SIMPLE: { ...def.jornadas.SIMPLE, ...((guardadas.jornadas || {}).SIMPLE || {}) },
      COMPLETA: { ...def.jornadas.COMPLETA, ...((guardadas.jornadas || {}).COMPLETA || {}) },
      APOYO: { ...def.jornadas.APOYO, ...((guardadas.jornadas || {}).APOYO || {}) },
    },
  };
}

function guardarReglas(escenarioId, reglas) {
  if (!existeEscenario(escenarioId)) throw new Error(`El recorrido "${escenarioId}" no tiene configuración`);
  const ruta = path.join(__dirname, 'data', 'escenarios', String(escenarioId), 'reglas.json');
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, JSON.stringify(reglas, null, 2));
}

// Escenario activo: el que está elegido en el front. node index.js arma ese.
const ACTIVO_PATH = path.join(__dirname, 'data', 'escenario_activo.json');

// Uno por dispositivo: { porTenant: { crianza: id, losmirasoles: id } } (el formato viejo { id } era de crianza)
function leerActivos() {
  try {
    const j = JSON.parse(fs.readFileSync(ACTIVO_PATH, 'utf8'));
    return j.porTenant || (j.id ? { crianza: j.id } : {});
  } catch { return {}; }
}

function leerEscenarioActivo() {
  const id = leerActivos()[leerTenantActivo()];
  if (id && existeEscenario(id)) return id;
  const hay = listarEscenarios();
  return hay.length ? hay[0].id : null;
}

function guardarEscenarioActivo(id) {
  if (!existeEscenario(id)) throw new Error(`El recorrido "${id}" no tiene configuración`);
  fs.mkdirSync(path.dirname(ACTIVO_PATH), { recursive: true });
  fs.writeFileSync(ACTIVO_PATH, JSON.stringify({ porTenant: { ...leerActivos(), [leerTenantActivo()]: id } }, null, 2));
}

module.exports = { TIPOS, leerDato, guardarDato, leerReglas, guardarReglas, leerEscenarioActivo, guardarEscenarioActivo };
