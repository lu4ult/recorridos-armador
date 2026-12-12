// escenarios.js
// Cada escenario es un recorrido distinto que se arma sobre la MISMA base de
// personas (CIMBRAPP), pero con sus propias reglas y sus propios requerimientos.
// Todo se edita desde el front (node server.js) y queda en data/escenarios/<id>/:
//
//   reglas.json   horario institucional, duración de las jornadas, turnos
//                 (si no existe, se usan las reglasPorDefecto de acá)
//   preferencias / interjurisdiccional / direcciones / ignorados  (ver datosEscenario.js)
//
// Para agregar un escenario nuevo: copiá uno de estos bloques con otra clave.
// La clave se usa como nombre de carpeta en data/escenarios/ y output/.
//
// Reglas (todas las horas en "HH:MM", las duraciones en horas o minutos según el nombre):
//   apertura / cierre       horario institucional DURO: nadie llega antes de la apertura
//                           (salvo llegadaAnticipadaMin) ni sale del CET después del cierre
//   llegadaAnticipadaMin    cuántos minutos antes de su horario de entrada (apertura, o el turno tarde) puede llegar un recorrido (esperan)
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

const { hhmmAMin: h, minAHhmm } = require('./utils');

const ESCENARIOS = {
  2027: {
    titulo: '2027',
    nombrePropuesta: 'Propuesta Claude 2027',
    reglasPorDefecto: {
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
    },
  },

  colonia: {
    titulo: 'Colonia 2027',
    nombrePropuesta: 'Propuesta Claude Colonia 2027',
    reglasPorDefecto: {
      apertura: '09:00',
      cierre: '15:00',
      llegadaAnticipadaMin: 10,
      turnosSimples: false,
      corrimientoTurnoMin: 60,
      salidasCadaMin: 10,
      todosEnPuntas: true,
      jornadas: {
        SIMPLE: { horas: 3, margenMin: 0 },
        COMPLETA: { horas: 5, margenMin: 15 },
        APOYO: { horas: 2.5, margenMin: 0 },
      },
    },
  },
};

// Cuánto MÁS que la jornada puede quedarse alguien (llegó unos minutos antes, el egreso sale en la grilla de salidas)
const EXCESO_ESTADIA_MAX_MIN = 15;
// Jornada flexible: si la única forma de no dejar a alguien sin recorrido es acortarle o alargarle la
// jornada más allá de lo que permiten las reglas, se puede hasta estos minutos (con un costo alto, y el
// armado avisa). Nunca se sale del horario institucional.
const JORNADA_FLEX_MIN = 60;
// Los vehículos pueden salir hasta 1:30 antes de la apertura y volver hasta 1:30 después del cierre
const FRANJA_VEHICULOS_MIN = 90;

function obtenerEscenario(id) {
  if (!Object.prototype.hasOwnProperty.call(ESCENARIOS, id)) {
    throw new Error(`Escenario "${id}" no existe. Opciones: ${Object.keys(ESCENARIOS).join(', ')}`);
  }
  return { id: String(id), ...ESCENARIOS[id] };
}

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
    // TARDE: lo ideal es cierre - jornada -> cierre; se puede correr hasta `corre` más temprano
    // (puede llegar llegadaAnticipadaMin antes de su horario y espera)
    const llMinT = Math.max(llegaDesde, C - D - corre - m - r.llegadaAnticipadaMin);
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

module.exports = { JORNADA_FLEX_MIN, JORNADAS, JORNADAS_CON_TURNO, ESCENARIOS, obtenerEscenario, validarReglas, construirCategorias, franjaVehiculos, resumenCategorias };
