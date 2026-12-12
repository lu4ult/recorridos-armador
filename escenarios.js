// escenarios.js
// Cada escenario es un recorrido distinto que se arma sobre la MISMA base de
// personas (CIMBRAPP), pero con sus propias reglas y sus propios requerimientos.
// Todo se edita desde el front (node server.js) y queda en data/escenarios/<id>/:
//
//   reglas.json   horario institucional, duración de las jornadas, turnos
//                 (si no existe, se usan las reglasPorDefecto de acá)
//   preferencias / interjurisdiccional / direcciones / ignorados  (ver datosEscenario.js)
//
// Los recorridos son las propuestas de CIMBRAPP: se eligen en el front y cada una tiene su
// configuración en data/escenarios/<id de CIMBRAPP>/ (y su salida en output/<id>/).
//
// Reglas (todas las horas en "HH:MM", las duraciones en horas o minutos según el nombre):
//   apertura / cierre       horario institucional DURO: nadie llega antes de la apertura
//                           (salvo llegadaAnticipadaMin) ni sale del CET después del cierre
//   llegadaAnticipadaMin    cuántos minutos antes de la APERTURA puede llegar el primer ingreso (esperan en la puerta).
//                           Solo para el primer ingreso: a mitad del día ya hay gente para recibirlos, no se espera
//   turnosSimples           true  = la simple (y el apoyo) van en dos turnos: MAÑANA desde la apertura y TARDE hasta el cierre
//                           false = turno único: la simple y el apoyo se ubican en cualquier lugar de la franja (colonia)
//   corrimientoTurnoMin     (solo con turnosSimples) cuánto se puede correr el turno manteniendo la jornada completa:
//                           con 60, la mañana va de 8-12 hasta 9-13 y la tarde de 12-16 hasta 11-15. Correrse
//                           tiene un costo chico, así que la mayoría queda en el horario principal
//   salidasCadaMin          cada cuántos minutos puede salir un recorrido del CET (10 = 7:00, 7:10, 7:20...).
//                           Tiene que dividir a 60. Más fino = más recorridos llegan justo a horario
//   todosEnPuntas           true = empezar y terminar con todos los vehículos: el primer ingreso del día sale con
//                           todos a la misma hora, y el último egreso también
//   jornadas.X.horas        duración de la jornada (lo que se busca respetar). X = SIMPLE, COMPLETA o APOYO
//   jornadas.X.margenMin    cuánto se puede acortar como máximo (simple: 0, nunca; completa: 15 en casos puntuales);
//                           acortarla tiene costo, así que el solver solo lo hace si no queda otra

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hhmmAMin: h, minAHhmm } = require('./utils');
const { leerTenantActivo } = require('./tenants');

// Cada recorrido es una propuesta de CIMBRAPP y se identifica con SU id de CIMBRAPP (el de la lista de
// recorridos: id de Firestore; los más viejos, creados antes desde acá, md5 de "recorrido" + nombre).
// Nunca se deduce el id del nombre si el recorrido ya existe allá. Su configuración vive en data/escenarios/<id>/,
// con escenario.json = { nombre, creado, copiaDe }.
const CARPETA = path.join(__dirname, 'data', 'escenarios');
const idDeNombre = (nombre) => crypto.createHash('md5').update(`recorrido${nombre}`).digest('hex');
const idValido = (id) => /^[A-Za-z0-9_-]{8,64}$/.test(String(id));

// Reglas de un recorrido nuevo que no copia la configuración de otro
const REGLAS_POR_DEFECTO = {
  apertura: '08:00',
  cierre: '16:00',
  llegadaAnticipadaMin: 10,
  turnosSimples: true,
  corrimientoTurnoMin: 60,
  salidasCadaMin: 10,
  todosEnPuntas: true,
  jornadas: {
    SIMPLE: { horas: 4, margenMin: 0 },
    COMPLETA: { horas: 7, margenMin: 15 },
    APOYO: { horas: 2.5, margenMin: 0 },
  },
};

// meta = { nombre, tenant, ... }. Los configurados antes de que hubiera dispositivos son de crianza.
function leerMeta(id) {
  if (!idValido(id)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(CARPETA, id, 'escenario.json'), 'utf8'));
    return { ...m, tenant: m.tenant || 'crianza' };
  } catch { return null; }
}

/** El recorrido tiene configuración acá Y es del dispositivo elegido */
const existeEscenario = (id, tenant = leerTenantActivo()) => {
  const m = leerMeta(id);
  return !!m && m.tenant === tenant;
};

/** Recorridos que tienen configuración guardada acá: [{ id, nombre }] */
function listarEscenarios() {
  let dirs = [];
  try { dirs = fs.readdirSync(CARPETA); } catch { /* todavía no hay */ }
  const tenant = leerTenantActivo();
  return dirs.filter(idValido).map((id) => ({ id, ...leerMeta(id) })).filter((e) => e.nombre && e.tenant === tenant).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}

function obtenerEscenario(id) {
  const meta = existeEscenario(id) ? leerMeta(id) : null;
  if (!meta) throw new Error(`El recorrido "${id}" no tiene configuración en este dispositivo. Elegilo en el front.`);
  return { id: String(id), titulo: meta.nombre, nombrePropuesta: meta.nombre, reglasPorDefecto: REGLAS_POR_DEFECTO };
}

/**
 * Crea la configuración de un recorrido. copiarDe = id de otro recorrido configurado: se copian sus
 * reglas, personas que cuentan, preferencias, direcciones, interjurisdiccionales e indicaciones (desde ahí
 * cada uno es independiente). Sin copiarDe, arranca con las reglas por defecto y todo vacío.
 */
function crearEscenario({ nombre, copiarDe = null, id = null }) {
  nombre = String(nombre || '').trim();
  if (!nombre) throw new Error('Falta el nombre del recorrido');
  // id = el de CIMBRAPP (los recorridos se crean allá, con id de Firestore)
  if (!id) throw new Error('Falta el id del recorrido de CIMBRAPP');
  id = String(id);
  if (!idValido(id)) throw new Error(`Id de recorrido inválido: ${id}`);
  if (leerMeta(id)) {
    if (existeEscenario(id)) return obtenerEscenario(id);
    throw new Error('Ese recorrido ya tiene configuración en otro dispositivo');
  }
  const dir = path.join(CARPETA, id);
  fs.mkdirSync(dir, { recursive: true });
  if (copiarDe) {
    if (!leerMeta(copiarDe)) throw new Error('El recorrido del que querés copiar la configuración no existe');
    for (const f of fs.readdirSync(path.join(CARPETA, copiarDe))) {
      if (f.endsWith('.json') && f !== 'escenario.json') fs.copyFileSync(path.join(CARPETA, copiarDe, f), path.join(dir, f));
    }
  }
  fs.writeFileSync(path.join(dir, 'escenario.json'), JSON.stringify({ nombre, tenant: leerTenantActivo(), creado: new Date().toISOString(), copiaDe: copiarDe || null }, null, 2));
  return obtenerEscenario(id);
}


// Cuánto MÁS que la jornada puede quedarse alguien (llegó unos minutos antes, el egreso sale en la grilla de salidas)
const EXCESO_ESTADIA_MAX_MIN = 15;
// Jornada flexible: si la única forma de no dejar a alguien sin recorrido es acortarle o alargarle la
// jornada más allá de lo que permiten las reglas, se puede hasta estos minutos (con un costo alto, y el
// armado avisa). Nunca se sale del horario institucional.
const JORNADA_FLEX_MIN = 60;
// Los vehículos pueden salir hasta 1:30 antes de la apertura y volver hasta 1:30 después del cierre
const FRANJA_VEHICULOS_MIN = 90;


// Jornadas que existen. Las que van por turno (mañana/tarde) cuando turnosSimples está tildado:
const JORNADAS = ['SIMPLE', 'COMPLETA', 'APOYO'];
const JORNADAS_CON_TURNO = ['SIMPLE', 'APOYO'];

const esHora = (v) => typeof v === 'string' && /^\d{1,2}:\d{2}$/.test(v);
const esNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Lista de errores (vacía si las reglas están bien) */
function validarReglas(r) {
  const err = [];
  if (!r || typeof r !== 'object') return ['Reglas vacías'];
  if (!esHora(r.apertura)) err.push('Apertura inválida');
  if (!esHora(r.cierre)) err.push('Cierre inválido');
  if (!esNum(r.llegadaAnticipadaMin)) err.push('Llegada anticipada inválida');
  if (typeof r.turnosSimples !== 'boolean') err.push('Turnos simples inválido');
  if (!esNum(r.corrimientoTurnoMin)) err.push('Corrimiento del turno inválido');
  if (typeof r.todosEnPuntas !== 'boolean') err.push('"Empezar y terminar con todos los vehículos" inválido');
  if (!Number.isInteger(r.salidasCadaMin) || r.salidasCadaMin < 5 || 60 % r.salidasCadaMin) err.push('"Salidas cada" tiene que ser 5, 10, 15, 20, 30 o 60 minutos');
  if (err.length) return err;
  const franja = h(r.cierre) - h(r.apertura);
  if (franja <= 0) return ['El cierre tiene que ser después de la apertura'];
  for (const j of JORNADAS) {
    const x = (r.jornadas || {})[j];
    if (!x || !esNum(x.horas) || x.horas <= 0) { err.push(`Duración de ${j} inválida`); continue; }
    if (!esNum(x.margenMin)) { err.push(`Margen de ${j} inválido`); continue; }
    if (x.horas * 60 - x.margenMin > franja) err.push(`La jornada ${j} (${x.horas} h menos ${x.margenMin} min) no entra entre ${r.apertura} y ${r.cierre}`);
    if (x.margenMin >= x.horas * 60) err.push(`El margen de ${j} no puede ser toda la jornada`);
  }
  for (const j of JORNADAS_CON_TURNO) {
    const S = r.jornadas[j];
    if (!err.length && r.turnosSimples && S.horas * 60 + r.corrimientoTurnoMin > franja) {
      err.push(`Corriendo el turno ${r.corrimientoTurnoMin} min, la jornada ${j.toLowerCase()} de ${S.horas} h se sale del horario institucional`);
    }
  }
  return err;
}

/**
 * Reglas del front -> categorías que usa el solver. Cada categoría tiene:
 *   llegada: ventana en la que tiene que LLEGAR al CET (objetivo = ideal, o null)
 *   salida:  ventana en la que tiene que SALIR del CET
 *   estadia: minutos entre llegada y salida { min, max, objetivo, minRegla, maxRegla }
 *            min/max: lo que se acepta como máximo (reglas ± JORNADA_FLEX_MIN, para no dejar a nadie afuera);
 *            minRegla/maxRegla: lo que piden las reglas (salirse cuesta caro y se avisa)
 *   llegadaRegla / salidaRegla: las ventanas sin la flexibilidad (para mostrar)
 * Claves: 'SIMPLE|MAÑANA', 'SIMPLE|TARDE', 'APOYO|MAÑANA', 'APOYO|TARDE', 'COMPLETA' (con turnosSimples)
 *         o 'SIMPLE', 'APOYO', 'COMPLETA' (turno único).
 */
function construirCategorias(r) {
  const A = h(r.apertura);
  const C = h(r.cierre);
  const llegaDesde = A - r.llegadaAnticipadaMin;

  const F = JORNADA_FLEX_MIN;
  const estadiaDe = (corta, D) => ({ min: Math.max(30, corta - F), max: D + EXCESO_ESTADIA_MAX_MIN + F, objetivo: D, minRegla: corta, maxRegla: D + EXCESO_ESTADIA_MAX_MIN });
  // ventana flexible (para no dejar a nadie afuera) + la de las reglas (para mostrar)
  const ventana = (min, max, objetivo, minFlex, maxFlex) => ({ flex: { min: minFlex, max: maxFlex, objetivo }, regla: { min, max, objetivo } });
  const categoria = (ll, sa, estadia) => ({ llegada: ll.flex, salida: sa.flex, estadia, llegadaRegla: ll.regla, salidaRegla: sa.regla });

  const libre = ({ horas, margenMin }) => {
    const D = horas * 60;
    const corta = D - margenMin;
    return categoria(
      ventana(llegaDesde, C - corta, null, llegaDesde, Math.min(C - 30, C - corta + F)),
      ventana(A + corta, C, null, Math.max(A + 30, A + corta - F), C),
      estadiaDe(corta, D),
    );
  };

  const cats = { COMPLETA: libre(r.jornadas.COMPLETA) };
  for (const j of JORNADAS_CON_TURNO) {
    const S = r.jornadas[j];
    if (!r.turnosSimples) { cats[j] = libre(S); continue; }
    const D = S.horas * 60;
    const m = S.margenMin;
    const corre = r.corrimientoTurnoMin;
    const estadia = estadiaDe(D - m, D);
    // MAÑANA: lo ideal es apertura -> apertura + jornada; se puede correr hasta `corre` más tarde
    const salMaxM = Math.min(C, A + corre + D + EXCESO_ESTADIA_MAX_MIN);
    cats[`${j}|MAÑANA`] = categoria(
      ventana(llegaDesde, A + corre + m, A, llegaDesde, Math.min(C - 30, A + corre + m + F)),
      ventana(A + D - m, salMaxM, A + D, Math.max(A + 30, A + D - m - F), Math.min(C, salMaxM + F)),
      estadia,
    );
    // TARDE: lo ideal es cierre - jornada -> cierre; se puede correr hasta `corre` más temprano.
    // Sin llegada anticipada: eso es solo para el primer ingreso, antes de la apertura
    const llMinT = Math.max(llegaDesde, C - D - corre - m);
    cats[`${j}|TARDE`] = categoria(
      ventana(llMinT, C - D + m, C - D, Math.max(llegaDesde, llMinT - F), Math.min(C - 30, C - D + m + F)),
      ventana(C - corre - m, C, C, Math.max(A + 30, C - corre - m - F), C),
      estadia,
    );
  }
  return cats;
}

/** Franja en la que pueden andar los vehículos (salidas del CET en la grilla de salidasCadaMin) */
function franjaVehiculos(r) {
  const grilla = (m) => Math.floor(m / r.salidasCadaMin) * r.salidasCadaMin;
  return {
    SALIDA_VEHICULO_MIN: grilla(h(r.apertura) - FRANJA_VEHICULOS_MIN),
    SALIDA_VEHICULO_MAX: grilla(h(r.cierre)),
    FIN_VEHICULO_MAX: h(r.cierre) + FRANJA_VEHICULOS_MIN,
  };
}

/** Texto legible de las categorías, para el front y la consola */
function resumenCategorias(cats) {
  const rango = (v) => `${minAHhmm(v.min)}–${minAHhmm(v.max)}`;
  const horas = (m) => `${+(m / 60).toFixed(2)} h`;
  return Object.entries(cats).map(([cat, c]) => ({
    categoria: cat,
    llegada: rango(c.llegadaRegla || c.llegada),
    salida: rango(c.salidaRegla || c.salida),
    estadia: `${horas(c.estadia.objetivo)} (mín. ${horas(c.estadia.minRegla ?? c.estadia.min)})`,
  }));
}

module.exports = { JORNADA_FLEX_MIN, JORNADAS, JORNADAS_CON_TURNO, REGLAS_POR_DEFECTO, idDeNombre, idValido, existeEscenario, listarEscenarios, crearEscenario, obtenerEscenario, validarReglas, construirCategorias, franjaVehiculos, resumenCategorias };
