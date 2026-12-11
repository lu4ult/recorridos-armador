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
const { ESCENARIOS } = require('./escenarios');

const TIPOS = ['preferencias', 'interjurisdiccional', 'direcciones', 'ignorados', 'indicaciones'];

function rutaDato(escenarioId, tipo) {
  if (!Object.prototype.hasOwnProperty.call(ESCENARIOS, escenarioId)) throw new Error(`Escenario "${escenarioId}" no existe`);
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
// pisan las reglasPorDefecto de escenarios.js.
function leerReglas(escenarioId) {
  const def = ESCENARIOS[escenarioId].reglasPorDefecto;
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
  if (!Object.prototype.hasOwnProperty.call(ESCENARIOS, escenarioId)) throw new Error(`Escenario "${escenarioId}" no existe`);
  const ruta = path.join(__dirname, 'data', 'escenarios', String(escenarioId), 'reglas.json');
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, JSON.stringify(reglas, null, 2));
}

// Escenario activo: el que está elegido en el front. node index.js arma ese.
const ACTIVO_PATH = path.join(__dirname, 'data', 'escenario_activo.json');

function leerEscenarioActivo() {
  try {
    const { id } = JSON.parse(fs.readFileSync(ACTIVO_PATH, 'utf8'));
    if (Object.prototype.hasOwnProperty.call(ESCENARIOS, id)) return id;
  } catch { /* todavía no se eligió ninguno */ }
  return Object.keys(ESCENARIOS)[0];
}

function guardarEscenarioActivo(id) {
  if (!Object.prototype.hasOwnProperty.call(ESCENARIOS, id)) throw new Error(`Escenario "${id}" no existe`);
  fs.mkdirSync(path.dirname(ACTIVO_PATH), { recursive: true });
  fs.writeFileSync(ACTIVO_PATH, JSON.stringify({ id }, null, 2));
}

module.exports = { TIPOS, leerDato, guardarDato, leerReglas, guardarReglas, leerEscenarioActivo, guardarEscenarioActivo };
