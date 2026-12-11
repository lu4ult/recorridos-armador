// solver.js  (versión 2: selección exacta de rutas)
//
// Idea: en vez de armar grupos de a uno (greedy) y corregir después, se
// generan miles de rutas candidatas razonables (grupos de personas cercanas
// que respetan capacidad, viaje máximo y compatibilidad horaria) y un solver
// de optimización entera (HiGHS) elige el MEJOR conjunto de rutas, la hora de
// salida y el vehículo de cada una, todo a la vez, para ingreso y egreso.
//
// Secciones:
//   1) CONFIG        - reglas de negocio y pesos (se toca solo esto)
//   2) MODELO        - personas crudas -> personas del solver (ventanas, etc.)
//   3) GEOMETRIA     - tiempos de viaje y evaluación de una ruta
//   4) CANDIDATOS    - generación de rutas candidatas
//   5) OPCIONES      - (ruta, vehículo, hora) factibles y su costo
//   6) MILP          - modelo de optimización y resolución
//   7) EXPORT        - formato del front / API
//   8) API           - GET personas, PUT recorridos
//   9) RESOLVER      - orquesta todo

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { haversineKm, hhmmAMin, minAHhmm } = require('./utils');
const { validarReglas, construirCategorias, franjaVehiculos } = require('./escenarios');
const { crearFiltro } = require('./indicaciones');

// =======================================================================
// 1) CONFIG
// =======================================================================

const h = hhmmAMin;

const CONFIG = {
  CET: { latitude: -36.6167, longitude: -64.2833 },

  // Tiempos de manejo: igual que el front, se usan los de Google (Routes API,
  // se guardan en data/tiempos_google.json para consultar cada par una sola vez).
  // Pegá acá la key (con Routes API habilitada y sin restricción de
  // referrer, porque se usa desde el servidor). Vacía = aproximación en línea recta.
  GOOGLE_API_KEY: 'AIzaSyDwNDFrkLes2vscGOGFMnbdrXalnhGeOo8', //casita, browser key
  VELOCIDAD_KMH: 28, // solo para el modo línea recta
  // Personas de la misma jornada/turno a menos de esta distancia (misma casa, ej.
  // hermanos geocodificados por separado) viajan siempre juntas y son una sola parada.
  MISMA_CASA_METROS: 15,
  // Como en el front: segundos por parada y duración total redondeada hacia arriba.
  SEGUNDOS_POR_PARADA: 45,
  REDONDEO_DURACION_MIN: 5,

  // Viaje de un pasajero (minutos arriba del vehículo): tope duro e ideal.
  VIAJE_MAX_MIN: 75,
  VIAJE_IDEAL_MIN: 60,

  // Cada cuántos minutos pueden salir los recorridos (lo pisa el escenario: salidasCadaMin).
  GRILLA_MIN: 30,
  // SALIDA_VEHICULO_MIN / SALIDA_VEHICULO_MAX / FIN_VEHICULO_MAX y CATEGORIAS
  // dependen del escenario (2027, colonia...): ver escenarios.js y aplicarEscenario().

  // Un vehículo puede empezar su siguiente recorrido hasta X min antes de que
  // termine el anterior (en la práctica duran menos por los ausentes).
  SOLAPE_TOLERADO_MIN: 15,

  // Regla "empezar y terminar con todos los vehículos" (reglas.todosEnPuntas): el primer ingreso del día
  // sale con todos los vehículos a la misma hora (ninguno sale antes), y el último egreso también
  // (ninguno sale después). TODOS_EN_PUNTAS y CIERRE los pone el escenario.
  TODOS_EN_PUNTAS: false,
  // Con esa regla, un ingreso de la primera tanda (sale hasta la apertura) puede "estirarse" hasta X min
  // (sale con los demás y espera antes de empezar a buscar), para no llegar antes de hora. Como en la
  // realidad: todos salen a las 8 y el más corto tarda 50 en vez de 40.
  ESPERA_MAX_MIN: 30,

  // Flota fija. conDependencia / sinDependencia = lugares de cada tipo.
  VEHICULOS: [
    { nombre: 'Minibus 15+1', conDependencia: 2, sinDependencia: 12 },
    { nombre: 'Furgon', conDependencia: 4, sinDependencia: 3 },
    { nombre: 'Minibus 9+1', conDependencia: 1, sinDependencia: 9, esHabilitacionInterjurisdiccional: true },
  ],

  // Pesos de la función de costo (menor = mejor).
  PESOS: {
    noAtendido: 100000, // persona sin recorrido: se evita a toda costa

    minutoVehiculo: 0.25, // cada minuto de vehículo ocupado
    porRuta: 80, // costo fijo por recorrido

    // minutoVehiculo: 1.0,
    // porRuta: 10, // costo fijo por recorrido

    excesoViaje: 2.0, // por persona y por minuto de viaje arriba de VIAJE_IDEAL_MIN
    viajeTotal: 0.05, // por persona y minuto de viaje (empuja viajes cortos)
    desvioObjetivo: 0.15, // por persona y minuto lejos de su horario objetivo
    desvioEstadia: 1.0, // por persona y minuto que su estadía se aparta de la jornada (ej. 3:30 en vez de 4 h)
    ordenDependencia: 2.0, // dependencia no sube última / baja primera
    salidaTemprana: 20, // recorrido que sale más de 1 h antes de la apertura
    balanceChofer: 0.5, // por minuto del vehículo más cargado
    espera: 0.5, // por minuto que un ingreso de la primera tanda espera para no llegar antes
    vehiculoSinPunta: 20000, // vehículo que no hace el primer ingreso / último egreso (con la regla activa)
  },

  // Generación de candidatos
  CANDIDATOS: {
    variantesPorSemilla: 12,
    maxPorPersona: 150, // se queda con las mejores N rutas por persona
    paresPorPersona: 10, // y además con su ruta sola y sus N mejores pares (para cubrir huecos)
  },

  LIMITE_SEGUNDOS_SOLVER: 240,
  GAP_RELATIVO: 0.01,
  // Opciones extra de HiGHS (ver documentación de HiGHS)
  OPCIONES_HIGHS: { mip_heuristic_effort: 0.3 },

  // API de CIMBRAPP (fijo, sin variables de entorno)
  API_BASE_URL: 'https://crianza.cimbrapp.online',
  TENANT: 'CRIANZA',
  NOMBRE_PROPUESTA: null, // lo pone el escenario
  ESCENARIO: null,
  // Indicaciones guardadas del escenario (indicaciones.js): lo arma resolver()
  FILTRO_INDICACIONES: null,
};

/**
 * Carga en CONFIG las reglas del escenario (horarios, estadías, franja de
 * vehículos, nombre de la propuesta). Hay que llamarla antes de resolver().
 */
function aplicarEscenario(escenario, reglas) {
  const errores = validarReglas(reglas);
  if (errores.length) throw new Error(`Reglas de "${escenario.titulo}" inválidas: ${errores.join('; ')}`);
  CONFIG.ESCENARIO = escenario.id;
  CONFIG.NOMBRE_PROPUESTA = escenario.nombrePropuesta;
  CONFIG.APERTURA = h(reglas.apertura);
  CONFIG.CIERRE = h(reglas.cierre);
  CONFIG.TODOS_EN_PUNTAS = reglas.todosEnPuntas === true;
  CONFIG.GRILLA_MIN = reglas.salidasCadaMin;
  Object.assign(CONFIG, franjaVehiculos(reglas));
  CONFIG.CATEGORIAS = construirCategorias(reglas);
}

// =======================================================================
// 2) MODELO
// =======================================================================

function normalizarDependencia(persona) {
  const v = (persona.dependencia_real || '').trim().toUpperCase();
  if (v === 'CON DEPENDENCIA') return { conDependencia: true, dudoso: false };
  if (v === 'SIN DEPENDENCIA') return { conDependencia: false, dudoso: false };
  return { conDependencia: false, dudoso: true };
}

/** Dirección `idx` de la persona, o null si no existe / no tiene coordenadas */
function direccionElegida(persona, idx) {
  const d = persona.direcciones && persona.direcciones[idx];
  if (!d || typeof d.latitude !== 'number' || typeof d.longitude !== 'number') return null;
  return { latitude: d.latitude, longitude: d.longitude, indice: idx, descripcion: d.description || null, etiqueta: d.description || `dirección ${idx + 1}` };
}

// Las preferencias y el flag interjurisdiccional cuelgan de cada DIRECCIÓN: clave `${personaId}#${indice}`.
// (Se acepta el formato viejo, solo por personaId, como si fuera de la dirección 0.)
function claveDePreferencias(persona, prefs, idx) {
  if (!prefs) return null;
  const k = `${persona.id}#${idx}`;
  if (prefs[k]) return k;
  if (idx !== 0) return null;
  if (prefs[persona.id]) return persona.id;
  const nombre = `${persona.lastName} ${persona.firstName || ''}`.trim().toLowerCase();
  return prefs[nombre] ? nombre : null;
}

function buscarPreferencias(persona, prefs, idx) {
  const k = claveDePreferencias(persona, prefs, idx);
  return k ? prefs[k] : [];
}

function esInterjDireccion(persona, interj, idx) {
  if (!interj) return false;
  return interj[`${persona.id}#${idx}`] === true || (idx === 0 && interj[persona.id] === true);
}

/** Preferencias de familias (OBLIGATORIAS) -> ventana [min,max] en minutos */
function calcularVentana(preferencias, tipo) {
  let min = 0;
  let max = 24 * 60;
  for (const p of preferencias || []) {
    if (p.tipo === `${tipo}_ANTES`) max = Math.min(max, h(p.valor));
    if (p.tipo === `${tipo}_DESPUES`) min = Math.max(min, h(p.valor));
  }
  return { min, max };
}

function claveCategoria(jornada, turno) {
  if (jornada === 'COMPLETA') return 'COMPLETA';
  if (jornada !== 'SIMPLE' && jornada !== 'APOYO') return null;
  if (CONFIG.CATEGORIAS[jornada]) return jornada; // turno único (ej. colonia): el turno no importa
  if (turno === 'MAÑANA' || turno === 'TARDE') return `${jornada}|${turno}`;
  return null;
}

/**
 * Personas crudas de la API -> personas del solver.
 * Devuelve también descartadas / dependenciaDudosa / preferencias contradictorias.
 */
function construirModelo(crudas, preferenciasPorPersona = {}, interjurisdiccionalPorPersona = {}, direccionesElegidas = {}) {
  const personas = [];
  const descartadas = [];
  const dependenciaDudosa = [];
  const advertencias = [];
  const preferenciasAplicadas = [];
  const clavesUsadas = new Set();

  for (const p of crudas) {
    const nombre = `${p.lastName || ''} ${p.firstName || ''}`.trim();
    const descartar = (motivo) => descartadas.push({ id: p.id, nombre, motivo });

    if (p.inactivo === true) { descartar('INACTIVO'); continue; }
    if (p.baja !== null && p.baja !== undefined) { descartar('BAJA'); continue; }

    const jornada = (p.jornada || '').trim().toUpperCase();
    const turno = (p.turno || '').trim().toUpperCase();
    const cat = claveCategoria(jornada, turno);
    if (!cat) {
      descartar(jornada === 'SIMPLE' || jornada === 'APOYO' ? `TURNO_NO_CONTEMPLADO (${p.turno || 'vacío'})` : `JORNADA_NO_CONTEMPLADA (${p.jornada || 'vacía'})`);
      continue;
    }
    // Dirección donde se la busca (ingreso) y donde se la deja (egreso). Por defecto, la primera.
    const elegida = (direccionesElegidas || {})[p.id] || {};
    const idxIN = Number.isInteger(elegida.ingreso) ? elegida.ingreso : 0;
    const idxOUT = Number.isInteger(elegida.egreso) ? elegida.egreso : 0;
    const direccionIN = direccionElegida(p, idxIN);
    const direccionOUT = direccionElegida(p, idxOUT);
    if (!direccionIN || !direccionOUT) {
      descartar(idxIN === 0 && idxOUT === 0 ? 'SIN_DIRECCION_UTILIZABLE' : 'DIRECCION_ELEGIDA_INVALIDA (la dirección elegida no existe o no tiene coordenadas)');
      continue;
    }

    const { conDependencia, dudoso } = normalizarDependencia(p);
    if (dudoso) dependenciaDudosa.push({ id: p.id, nombre, valorOriginal: p.dependencia_real });

    const prefsIN = buscarPreferencias(p, preferenciasPorPersona, idxIN);
    const prefsOUT = buscarPreferencias(p, preferenciasPorPersona, idxOUT);
    const ventanas = {
      INGRESO: calcularVentana(prefsIN, 'INGRESO'), // hora de RECOGIDA en la dirección de ingreso
      EGRESO: calcularVentana(prefsOUT, 'EGRESO'), // hora de salida del CET
      LLEGADA: calcularVentana(prefsOUT, 'LLEGADA'), // hora de llegada (bajada) en la dirección de egreso
    };
    for (const tipo of Object.keys(ventanas)) {
      if (ventanas[tipo].min > ventanas[tipo].max) {
        advertencias.push({
          tipo: 'PREFERENCIA_CONTRADICTORIA',
          personas: [nombre],
          detalle: `Las preferencias de ${tipo} se contradicen entre sí. Se ignoraron; corregilas en el front.`,
        });
        ventanas[tipo] = { min: 0, max: 24 * 60 };
      }
    }
    const ventanaIngreso = ventanas.INGRESO;
    const ventanaEgreso = ventanas.EGRESO;
    const ventanaLlegada = ventanas.LLEGADA;

    // Diagnóstico de preferencias: qué se aplica y qué no
    const etiqueta = (i) => (p.direcciones[i] && p.direcciones[i].description) || `dirección ${i + 1}`;
    const cargadas = [];
    p.direcciones.forEach((_, idx) => {
      const k = claveDePreferencias(p, preferenciasPorPersona, idx);
      if (!k) return;
      clavesUsadas.add(k);
      const sinUso = preferenciasPorPersona[k].filter((pref) => (String(pref.tipo).startsWith('INGRESO_') ? idxIN : idxOUT) !== idx);
      if (sinUso.length) {
        advertencias.push({
          tipo: 'PREFERENCIA_SIN_USO',
          personas: [nombre],
          detalle: `Tiene ${sinUso.map((x) => `${x.tipo} ${x.valor}`).join(', ')} cargada en "${etiqueta(idx)}", pero esa dirección no es la elegida para ese sentido (se busca en "${etiqueta(idxIN)}", se deja en "${etiqueta(idxOUT)}"). NO se aplica.`,
        });
      }
    });
    const fueraDeDefecto = (v) => v.min > 0 || v.max < 24 * 60;
    const rango = (v) => [v.min > 0 ? `desde ${minAHhmm(v.min)}` : '', v.max < 24 * 60 ? `hasta ${minAHhmm(v.max)}` : ''].filter(Boolean).join(' ');
    if (fueraDeDefecto(ventanaIngreso)) cargadas.push(`recogida ${rango(ventanaIngreso)} en "${etiqueta(idxIN)}"`);
    if (fueraDeDefecto(ventanaEgreso)) cargadas.push(`salida del CET ${rango(ventanaEgreso)}`);
    if (fueraDeDefecto(ventanaLlegada)) cargadas.push(`llegada al destino ${rango(ventanaLlegada)} en "${etiqueta(idxOUT)}"`);
    if (cargadas.length) preferenciasAplicadas.push(`${nombre}: ${cargadas.join('; ')}`);

    const reglas = CONFIG.CATEGORIAS[cat];
    personas.push({
      idx: personas.length,
      personaId: p.id,
      nombre,
      jornada,
      categoria: cat,
      conDependencia,
      direccionIN,
      direccionOUT,
      esInterjIN: esInterjDireccion(p, interjurisdiccionalPorPersona, idxIN),
      esInterjOUT: esInterjDireccion(p, interjurisdiccionalPorPersona, idxOUT),
      llegada: reglas.llegada,
      salida: reglas.salida,
      estadia: reglas.estadia,
      ventanaIngreso, // hora de RECOGIDA en su casa
      ventanaEgreso, // hora de salida del CET
      ventanaLlegada, // hora de llegada (bajada) en la dirección de egreso
    });
  }

  // Claves de preferencias que existen pero no se usaron (persona descartada, dirección que ya no existe...)
  const idsCrudos = new Set(crudas.map((c) => String(c.id)));
  for (const key of Object.keys(preferenciasPorPersona || {})) {
    if (clavesUsadas.has(key)) continue;
    if (idsCrudos.has(key.split('#')[0])) {
      advertencias.push({
        tipo: 'PREFERENCIA_HUERFANA',
        personas: [key],
        detalle: 'Hay preferencias guardadas con esta clave pero no se usaron: la persona fue descartada o esa dirección ya no existe.',
      });
    }
  }
  return { personas, descartadas, dependenciaDudosa, advertencias, preferenciasAplicadas };
}

// =======================================================================
// 3) GEOMETRIA
// =======================================================================

const PARADA_MIN = () => CONFIG.SEGUNDOS_POR_PARADA / 60;

function clavePunto(p) {
  return `${p.latitude.toFixed(5)},${p.longitude.toFixed(5)}`;
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function matrizLineaRecta(puntos) {
  return puntos.map((a) => puntos.map((b) => (haversineKm(a, b) / CONFIG.VELOCIDAD_KMH) * 60));
}

/**
 * Tiempos de manejo (minutos, dirigidos: i->j puede ser distinto de j->i) según Google
 * Routes API (computeRouteMatrix). Se guardan en data/tiempos_google.json: cada par de puntos se
 * consulta una sola vez, así que las corridas siguientes no gastan cuota.
 */
async function matrizGoogle(puntos, log) {
  const archivo = path.join(__dirname, 'data', 'tiempos_google.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(archivo, 'utf8')); } catch { /* sin caché todavía */ }

  const k = puntos.map(clavePunto);
  const par = (i, j) => `${k[i]}>${k[j]}`;
  const T = 25; // 25x25 = 625 elementos por consulta (el máximo de Routes API sin tráfico)
  let consultas = 0;
  let sinRuta = 0;
  const wp = (i) => ({ waypoint: { location: { latLng: { latitude: puntos[i].latitude, longitude: puntos[i].longitude } } } });

  for (let i0 = 0; i0 < puntos.length; i0 += T) {
    for (let j0 = 0; j0 < puntos.length; j0 += T) {
      const oi = []; const dj = [];
      for (let i = i0; i < Math.min(i0 + T, puntos.length); i++) oi.push(i);
      for (let j = j0; j < Math.min(j0 + T, puntos.length); j++) dj.push(j);
      const falta = (i, j) => k[i] !== k[j] && cache[par(i, j)] === undefined;
      const oiM = oi.filter((i) => dj.some((j) => falta(i, j)));
      if (!oiM.length) continue;
      const djM = dj.filter((j) => oiM.some((i) => falta(i, j))); // solo filas/columnas con pares nuevos

      let elementos = null;
      for (let intento = 0; intento < 4 && !elementos; intento++) {
        const res = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': CONFIG.GOOGLE_API_KEY,
            'X-Goog-FieldMask': 'originIndex,destinationIndex,duration,condition',
          },
          body: JSON.stringify({ origins: oiM.map(wp), destinations: djM.map(wp), travelMode: 'DRIVE' }),
        });
        const body = await res.json();
        if (res.status === 429) { await dormir(20000); continue; } // límite por minuto: esperar y reintentar
        if (!res.ok) throw new Error(`Google Routes API: ${res.status} ${(body.error && body.error.message) || JSON.stringify(body)}`);
        elementos = body;
      }
      if (!elementos) throw new Error('Google Routes API: límite de cuota excedido, reintentá en un rato');
      for (const el of elementos) {
        const i = oiM[el.originIndex || 0];
        const j = djM[el.destinationIndex || 0];
        if (el.condition === 'ROUTE_EXISTS' && el.duration) cache[par(i, j)] = parseFloat(el.duration) / 60;
        else { cache[par(i, j)] = -1; sinRuta++; }
      }
      consultas++;
      await dormir(oiM.length * djM.length * 25); // límite de la API: 3000 elementos por minuto
    }
  }
  if (consultas > 0) {
    fs.mkdirSync(path.dirname(archivo), { recursive: true });
    fs.writeFileSync(archivo, JSON.stringify(cache));
  }
  log(`tiempos de Google: ${consultas} consultas nuevas${sinRuta ? `, ${sinRuta} pares sin ruta (se usó línea recta)` : ''}`);

  const recta = matrizLineaRecta(puntos);
  return puntos.map((_, i) => puntos.map((__, j) => {
    if (k[i] === k[j]) return 0;
    const v = cache[par(i, j)];
    return v >= 0 ? v : recta[i][j];
  }));
}

/** Matriz de tiempos entre puntos [{latitude, longitude}] en minutos */
async function obtenerMatrizTiempos(puntos, log = () => { }) {
  if (!CONFIG.GOOGLE_API_KEY) {
    log('tiempos: línea recta (sin GOOGLE_API_KEY en CONFIG; los tiempos no van a coincidir con los del front)');
    return matrizLineaRecta(puntos);
  }
  return matrizGoogle(puntos, log);
}

/** Id de "casa" para cada punto: los que están a menos de MISMA_CASA_METROS comparten id */
function agruparCasas(dirs) {
  const raiz = dirs.map((_, i) => i);
  const find = (i) => (raiz[i] === i ? i : (raiz[i] = find(raiz[i])));
  for (let i = 0; i < dirs.length; i++) {
    for (let j = i + 1; j < dirs.length; j++) {
      if (haversineKm(dirs[i], dirs[j]) * 1000 <= CONFIG.MISMA_CASA_METROS) raiz[find(j)] = find(i);
    }
  }
  return dirs.map((_, i) => find(i));
}

/** Contexto de un sentido: IN usa la dirección de ingreso de cada persona, OUT la de egreso */
async function crearContexto(personas, dir, log = () => { }) {
  const n = personas.length;
  const puntos = personas.map((p) => (dir === 'IN' ? p.direccionIN : p.direccionOUT));
  const t = await obtenerMatrizTiempos([...puntos, CONFIG.CET], log);
  // Misma dirección + misma jornada/turno => viajan siempre juntos (ej. hermanos)
  const lugar = agruparCasas(puntos);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j && lugar[i] === lugar[j]) t[i][j] = 0;
  const mates = personas.map((p, i) => personas.map((_, j) => j).filter((j) => j !== i && lugar[j] === lugar[i] && personas[j].categoria === p.categoria));
  return { personas, dir, puntos, n, CET: n, t, lugar, mates, cache: new Map() };
}

/** ¿Alguna de las personas necesita el vehículo habilitado interjurisdiccional en este sentido? */
function requiereInter(personas, ids, dir) {
  return ids.some((i) => (dir === 'IN' ? personas[i].esInterjIN : personas[i].esInterjOUT));
}

/** Completa un conjunto de personas con quienes tienen que viajar con ellas */
function expandir(ctx, ids) {
  const set = new Set(ids);
  for (const i of ids) for (const m of ctx.mates[i]) set.add(m);
  return [...set];
}

/** Minutos totales (sin redondear) de salir del CET, visitar `seq` en ese orden y volver */
function duracionSecuencia(ctx, seq) {
  const { t, CET } = ctx;
  let paradas = 1;
  let d = t[CET][seq[0]] + t[seq[seq.length - 1]][CET];
  for (let i = 1; i < seq.length; i++) {
    d += t[seq[i - 1]][seq[i]];
    if (ctx.lugar[seq[i]] !== ctx.lugar[seq[i - 1]]) paradas++; // misma casa = una sola parada
  }
  return d + PARADA_MIN() * paradas;
}

/** Mejor orden de visita (vecino más cercano + 2-opt) considerando tiempos dirigidos */
function mejorSecuencia(ctx, ids) {
  const { t, CET } = ctx;
  if (ids.length === 1) return [...ids];
  const resto = [...ids];
  const nn = [];
  let actual = CET;
  while (resto.length) {
    let bi = 0;
    for (let i = 1; i < resto.length; i++) if (t[actual][resto[i]] < t[actual][resto[bi]]) bi = i;
    actual = resto.splice(bi, 1)[0];
    nn.push(actual);
  }
  let mejorSeq = null;
  let mejorD = Infinity;
  for (let seq of [nn, [...nn].reverse()]) {
    let d = duracionSecuencia(ctx, seq);
    let mejoro = true;
    while (mejoro) {
      mejoro = false;
      for (let i = 0; i < seq.length - 1; i++) {
        for (let j = i + 1; j < seq.length; j++) {
          const cand = [...seq.slice(0, i), ...seq.slice(i, j + 1).reverse(), ...seq.slice(j + 1)];
          const c = duracionSecuencia(ctx, cand);
          if (c < d - 1e-9) { seq = cand; d = c; mejoro = true; }
        }
      }
    }
    if (d < mejorD) { mejorD = d; mejorSeq = seq; }
  }
  return mejorSeq;
}

/**
 * Evalúa una ruta (conjunto de personas) para un sentido. Tiempos relativos a la
 * salida del vehículo desde el CET (minuto 0).
 *  - IN:  sale vacío hasta la parada más lejana y vuelve recogiendo hasta el CET.
 *  - OUT: sale cargado, deja gente de cerca a lejos y vuelve vacío.
 * Igual que el front: la duración total se redondea hacia arriba a múltiplos de
 * REDONDEO_DURACION_MIN (con SEGUNDOS_POR_PARADA por parada).
 * `orden` va siempre de la parada más cercana al CET a la más lejana.
 */
function evaluarRuta(ctx, ids, dir) {
  const key = dir + '|' + [...ids].sort((a, b) => a - b).join(',');
  const hit = ctx.cache.get(key);
  if (hit) return hit;

  const { t, CET, personas } = ctx;
  const P = PARADA_MIN();
  const R = CONFIG.REDONDEO_DURACION_MIN;
  const seq = mejorSecuencia(ctx, ids); // orden de visita del vehículo
  const n = seq.length;

  const llega = new Array(n); // minuto en que el vehículo llega a cada parada (orden de visita)
  llega[0] = t[CET][seq[0]];
  for (let i = 1; i < n; i++) llega[i] = llega[i - 1] + (ctx.lugar[seq[i]] !== ctx.lugar[seq[i - 1]] ? P : 0) + t[seq[i - 1]][seq[i]];
  const D = Math.ceil((llega[n - 1] + P + t[seq[n - 1]][CET]) / R - 1e-9) * R;

  let orden, recogida = null, viajeIn = null, viajeOut = null;
  if (dir === 'IN') {
    orden = [...seq].reverse();
    recogida = orden.map((_, i) => llega[n - 1 - i]);
    viajeIn = recogida.map((r) => D - r);
  } else {
    orden = seq;
    viajeOut = llega;
  }

  // inversiones de orden de dependencia (dependiente con no-dependiente más cerca del CET)
  let inversiones = 0;
  for (let i = 0; i < n; i++) {
    if (!personas[orden[i]].conDependencia) continue;
    for (let j = 0; j < i; j++) if (!personas[orden[j]].conDependencia) inversiones++;
  }

  const ev = {
    orden,
    D,
    ocupacion: Math.ceil(D / 15) * 15, // lo que ocupa al vehículo en la grilla de 15 min
    recogida,
    viajeIn,
    viajeOut,
    viajeMaxIn: viajeIn ? Math.max(...viajeIn) : 0,
    viajeMaxOut: viajeOut ? Math.max(...viajeOut) : 0,
    inversiones,
  };
  ctx.cache.set(key, ev);
  return ev;
}

// =======================================================================
// 4) CANDIDATOS
// =======================================================================

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function composicion(personas, ids) {
  let con = 0;
  for (const i of ids) if (personas[i].conDependencia) con++;
  return { con, sin: ids.length - con };
}

function cabeEnVehiculo(v, comp, requiereInter) {
  return comp.con <= v.conDependencia && comp.sin <= v.sinDependencia && (!requiereInter || v.esHabilitacionInterjurisdiccional === true);
}

function ventanaDir(p, dir) {
  return dir === 'IN' ? p.llegada : p.salida;
}

/** Genera rutas candidatas (conjuntos de ids) para una dirección */
function generarCandidatos(ctx, dir) {
  const { personas, t, CET } = ctx;
  const n = personas.length;
  const rng = mulberry32(dir === 'IN' ? 12345 : 67890);
  const hallados = new Map();

  const sinPeso = (ids) => ids.length;
  void sinPeso;

  const probar = (ids0) => {
    const ids = expandir(ctx, ids0);
    const key = [...ids].sort((a, b) => a - b).join(',');
    if (hallados.has(key)) return true;
    // compatibilidad horaria gruesa
    let lo = -Infinity, hi = Infinity;
    for (const i of ids) { const w = ventanaDir(personas[i], dir); lo = Math.max(lo, w.min); hi = Math.min(hi, w.max); }
    if (lo > hi) return false;
    const comp = composicion(personas, ids);
    const inter = requiereInter(personas, ids, dir);
    if (!CONFIG.VEHICULOS.some((v) => cabeEnVehiculo(v, comp, inter))) return false;
    const ev = evaluarRuta(ctx, ids, dir);
    if ((dir === 'IN' ? ev.viajeMaxIn : ev.viajeMaxOut) > CONFIG.VIAJE_MAX_MIN) return false;
    hallados.set(key, [...ids].sort((a, b) => a - b));
    return true;
  };

  const distAlGrupo = (j, grupo, modo) => {
    if (modo === 'centroide') {
      let la = 0, lo = 0;
      for (const g of grupo) { la += ctx.puntos[g].latitude; lo += ctx.puntos[g].longitude; }
      return haversineKm({ latitude: la / grupo.length, longitude: lo / grupo.length }, ctx.puntos[j]);
    }
    let m = Infinity;
    for (const g of grupo) m = Math.min(m, t[g][j]);
    return m;
  };

  const crecer = (semilla, modo, kAzar) => {
    let grupo = expandir(ctx, [semilla]);
    if (!probar(grupo)) return;
    while (true) {
      const pend = [];
      for (let j = 0; j < n; j++) if (!grupo.includes(j)) pend.push({ j, d: distAlGrupo(j, grupo, modo) });
      pend.sort((a, b) => a.d - b.d);
      const orden = [];
      if (kAzar > 1) {
        const top = pend.slice(0, kAzar);
        while (top.length) orden.push(top.splice(Math.floor(rng() * top.length), 1)[0]);
        orden.push(...pend.slice(kAzar, kAzar + 4));
      } else orden.push(...pend.slice(0, 8));
      let agregado = false;
      for (const { j } of orden) {
        const nuevo = expandir(ctx, [...grupo, j]);
        if (probar(nuevo)) { grupo = nuevo; agregado = true; break; }
      }
      if (!agregado) break;
    }
  };

  // 1) crecimiento desde cada semilla con distintas reglas
  const modos = [['miembros', 1], ['centroide', 1], ['miembros', 3], ['centroide', 3], ['miembros', 4], ['centroide', 5]];
  for (let s = 0; s < n; s++) {
    for (let v = 0; v < CONFIG.CANDIDATOS.variantesPorSemilla; v++) {
      const [modo, k] = modos[v % modos.length];
      crecer(s, modo, k);
    }
  }

  // 2) barrido angular y radial alrededor del CET
  const ang = (i) => Math.atan2(ctx.puntos[i].latitude - CONFIG.CET.latitude, ctx.puntos[i].longitude - CONFIG.CET.longitude);
  const porAngulo = [...Array(n).keys()].sort((a, b) => ang(a) - ang(b));
  for (let i = 0; i < n; i++) {
    for (let len = 2; len <= 14; len++) {
      const ids = [];
      for (let k = 0; k < len; k++) ids.push(porAngulo[(i + k) % n]);
      probar(ids);
    }
  }

  // 3) todos los pares (garantiza alternativas chicas)
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) probar([i, j]);
  for (let i = 0; i < n; i++) probar([i]);

  // 4) a cada ruta se le saca una persona (variantes)
  for (const ids of [...hallados.values()]) {
    if (ids.length < 3) continue;
    for (let k = 0; k < ids.length; k++) probar(ids.filter((_, q) => q !== k));
  }

  return [...hallados.values()];
}

// =======================================================================
// 5) OPCIONES (ruta, vehículo, hora)
// =======================================================================

function horasDeSalida() {
  const out = [];
  for (let s = CONFIG.SALIDA_VEHICULO_MIN; s <= CONFIG.SALIDA_VEHICULO_MAX; s += CONFIG.GRILLA_MIN) out.push(s);
  return out;
}

/** ¿Salir a `s` cumple las ventanas de todos? (restricciones duras) */
function inicioFactible(ctx, dir, ev, s) {
  const { personas } = ctx;
  if (s + ev.ocupacion > CONFIG.FIN_VEHICULO_MAX + 1e-9) return false;
  if (dir === 'IN') {
    const llegada = s + ev.D;
    return ev.orden.every((id, i) => {
      const p = personas[id];
      const rec = s + ev.recogida[i];
      return llegada >= p.llegada.min - 1e-9 && llegada <= p.llegada.max + 1e-9 && rec >= p.ventanaIngreso.min - 1e-9 && rec <= p.ventanaIngreso.max + 1e-9;
    });
  }
  return ev.orden.every((id, i) => {
    const p = personas[id];
    const bajada = s + ev.viajeOut[i];
    return s >= p.salida.min && s <= p.salida.max && s >= p.ventanaEgreso.min && s <= p.ventanaEgreso.max
      && bajada >= p.ventanaLlegada.min - 1e-9 && bajada <= p.ventanaLlegada.max + 1e-9;
  });
}

function costoRuta(ctx, dir, ev, s) {
  const W = CONFIG.PESOS;
  const { personas } = ctx;
  let c = W.minutoVehiculo * ev.ocupacion + W.porRuta + W.ordenDependencia * ev.inversiones;
  if (s < CONFIG.APERTURA - 60) c += W.salidaTemprana;
  const viajes = dir === 'IN' ? ev.viajeIn : ev.viajeOut;
  ev.orden.forEach((id, i) => {
    const p = personas[id];
    c += W.excesoViaje * Math.max(0, viajes[i] - CONFIG.VIAJE_IDEAL_MIN) + W.viajeTotal * viajes[i];
    const w = ventanaDir(p, dir);
    if (w.objetivo != null) {
      const hora = dir === 'IN' ? s + ev.D : s;
      c += W.desvioObjetivo * Math.abs(hora - w.objetivo);
    }
  });
  return c;
}

/** La misma ruta, saliendo a horario pero esperando w minutos antes de la primera parada */
function conEspera(ev, w) {
  const D = ev.D + w;
  return { ...ev, D, ocupacion: Math.ceil(D / 15) * 15, recogida: ev.recogida.map((r) => r + w), espera: (ev.espera || 0) + w };
}

/** Expande candidatos a opciones factibles y poda las peores por persona */
function construirOpciones(ctx, dir, candidatos) {
  const { personas } = ctx;
  const starts = horasDeSalida();
  const clusters = [];

  for (const ids of candidatos) {
    const ev = evaluarRuta(ctx, ids, dir);
    const comp = composicion(personas, ids);
    const inter = requiereInter(personas, ids, dir);
    const vehs = CONFIG.VEHICULOS.map((v, vi) => ({ v, vi })).filter(({ v }) => cabeEnVehiculo(v, comp, inter));
    const ss = starts.filter((s) => inicioFactible(ctx, dir, ev, s));
    let opts = ss.map((s) => ({ s, costo: costoRuta(ctx, dir, ev, s) }));
    if (dir === 'IN' && CONFIG.TODOS_EN_PUNTAS) {
      // primera tanda: puede salir con los demás y esperar antes de empezar a buscar
      for (const s of starts) {
        if (s > CONFIG.APERTURA) break;
        for (let w = CONFIG.GRILLA_MIN; w <= CONFIG.ESPERA_MAX_MIN; w += CONFIG.GRILLA_MIN) {
          const ev2 = conEspera(ev, w);
          if (inicioFactible(ctx, dir, ev2, s)) opts.push({ s, ev: ev2, costo: costoRuta(ctx, dir, ev2, s) + CONFIG.PESOS.espera * w });
        }
      }
    }
    if (!vehs.length || !opts.length) continue;
    const permitido = CONFIG.FILTRO_INDICACIONES;
    if (permitido) {
      // indicaciones guardadas: se queda con las horas/vehículos que las cumplen
      const personaIds = ids.map((i) => String(personas[i].personaId));
      opts = opts.map((o) => {
        const horaCet = dir === 'IN' ? o.s + (o.ev || ev).D : o.s;
        const vis = vehs.filter(({ v }) => permitido({ dir, personaIds, inicio: o.s, horaCet, vehiculo: v.nombre })).map(({ vi }) => vi);
        if (!vis.length) return null;
        return vis.length === vehs.length ? o : { ...o, vis: new Set(vis) };
      }).filter(Boolean);
      if (!opts.length) continue;
    }
    const mejor = Math.min(...opts.map((o) => o.costo));
    clusters.push({ ids, ev, vehs, opts, mejorPorPersona: mejor / ids.length });
  }

  // poda: por persona, las N rutas con mejor costo por persona. Además se quedan siempre la ruta
  // sola de cada uno y sus mejores pares: son "caros" por persona pero sirven para cubrir huecos
  // (sin ellos el armado deja gente afuera aunque sobre lugar).
  const K = CONFIG.CANDIDATOS.maxPorPersona;
  const PARES = CONFIG.CANDIDATOS.paresPorPersona;
  const porPersona = new Map();
  clusters.forEach((c, k) => c.ids.forEach((id) => {
    if (!porPersona.has(id)) porPersona.set(id, []);
    porPersona.get(id).push(k);
  }));
  const conservar = new Set();
  for (const [, ks] of porPersona) {
    ks.sort((a, b) => clusters[a].mejorPorPersona - clusters[b].mejorPorPersona);
    ks.slice(0, K).forEach((k) => conservar.add(k));
    const chicas = ks.filter((k) => clusters[k].ids.length <= 2);
    chicas.filter((k) => clusters[k].ids.length === 1).forEach((k) => conservar.add(k));
    chicas.filter((k) => clusters[k].ids.length === 2).slice(0, PARES).forEach((k) => conservar.add(k));
  }
  return clusters.filter((_, k) => conservar.has(k));
}

// =======================================================================
// 6) MILP
// =======================================================================

function fmt(x) {
  return Number(x).toFixed(4);
}

function expr(terms) {
  // terms: [[coef, nombre]]
  let out = '';
  terms.forEach(([c, nom], i) => {
    const signo = c < 0 ? '-' : '+';
    out += `${i === 0 ? (c < 0 ? '- ' : '') : ` ${signo} `}${fmt(Math.abs(c))} ${nom}`;
    if ((i + 1) % 8 === 0) out += '\n   ';
  });
  return out || '0 Lmax';
}

/**
 * Horas de la grilla de salidas que ocupa un recorrido en su vehículo: desde que sale hasta
 * SOLAPE_TOLERADO_MIN antes de que termine (el siguiente puede arrancar un poco antes). Dos recorridos
 * del mismo vehículo se pisan si y solo si comparten alguna de estas horas.
 */
function franjasOcupadas(s, ocupacion) {
  const out = [s];
  for (let t = s + CONFIG.GRILLA_MIN; t < s + ocupacion - CONFIG.SOLAPE_TOLERADO_MIN - 1e-9; t += CONFIG.GRILLA_MIN) out.push(t);
  return out;
}

/**
 * MILP sobre uno o dos sentidos a la vez (comparten vehículos). Elige rutas, hora y vehículo.
 * Cada parte: { dir, personas, clusters, pareja, excluir }
 *  - pareja: Map personaIdx -> hora ya fijada en el otro sentido (llegada al CET si esta parte es OUT,
 *    salida del CET si es IN). Con pareja, solo se admiten horas con estadía dentro de [min,max] y
 *    cada minuto lejos de la jornada objetivo cuesta desvioEstadia.
 *    Sin pareja, solo se admiten horas que dejen algún horario posible en el otro sentido.
 *    Quien no tiene hora en el otro sentido (quedó afuera ahí) se trata como sin pareja, para poder
 *    recuperarlo en la vuelta siguiente.
 *  - excluir: personas que no se arman en esta parte (quedan sin recorrido).
 * ocupado: Set `${vi}|${minuto}` de franjas ya tomadas; cargaFija: minutos que ya tiene cada vehículo.
 */
/** Horas candidatas para la "punta": el primer ingreso sale hasta la apertura; el último egreso, en las 2 h antes del cierre */
function horasDePunta(dir, horas) {
  const ok = dir === 'IN' ? (s) => s <= CONFIG.APERTURA : (s) => s >= CONFIG.CIERRE - 120 && s <= CONFIG.CIERRE;
  return [...new Set(horas)].filter(ok).sort((a, b) => a - b);
}

/**
 * Regla "empezar y terminar con todos los vehículos": vehículos que no salen en el primer ingreso
 * (la hora del ingreso más temprano) o en el último egreso (la hora del egreso más tarde).
 * Lista vacía si la regla no está activa.
 */
function vehiculosSinPunta(elegidas, dirs = ['IN', 'OUT']) {
  if (!CONFIG.TODOS_EN_PUNTAS) return [];
  const faltan = [];
  for (const dir of dirs) {
    const rs = elegidas.filter((y) => y.dir === dir);
    if (!rs.length) continue;
    const t = dir === 'IN' ? Math.min(...rs.map((y) => y.s)) : Math.max(...rs.map((y) => y.s));
    CONFIG.VEHICULOS.forEach((v, vi) => {
      if (!rs.some((y) => y.vi === vi && y.s === t)) faltan.push({ dir, vehiculo: v.nombre, hora: t });
    });
  }
  return faltan;
}

function resolverSentidos(highs, partes, { ocupado = new Set(), cargaFija = [], limiteSegundos, gap, conPunta = true }) {
  const W = CONFIG.PESOS;
  const ys = []; // { dir, vi, s, costo, ocupacion, ev, ids }
  const yPorPersona = { IN: new Map(), OUT: new Map() };
  const filasTiempo = new Map();

  for (const { dir, personas, clusters, pareja = null, excluir = new Set() } of partes) {
    for (const cl of clusters) {
      if (cl.ids.some((id) => excluir.has(id))) continue;
      for (const o of cl.opts) {
        const ev = o.ev || cl.ev; // con espera (primera tanda) o la ruta tal cual
        let costo = o.costo;
        let ok = true;
        for (const id of cl.ids) {
          const p = personas[id];
          const { min, max, objetivo } = p.estadia;
          if (pareja && pareja.has(id)) {
            const otra = pareja.get(id);
            const e = dir === 'IN' ? otra - (o.s + ev.D) : o.s - otra;
            if (e < min - 1e-9 || e > max + 1e-9) { ok = false; break; }
            if (objetivo != null) costo += W.desvioEstadia * Math.abs(e - objetivo);
          } else if (dir === 'IN') {
            // tiene que quedar alguna salida del CET con estadía válida
            const a = o.s + ev.D;
            const dMin = Math.max(p.salida.min, p.ventanaEgreso.min);
            const dMax = Math.min(p.salida.max, p.ventanaEgreso.max);
            if (a + max < dMin - 1e-9 || a + min > dMax + 1e-9) { ok = false; break; }
          } else if (o.s - min < p.llegada.min - 1e-9 || o.s - max > p.llegada.max + 1e-9) { ok = false; break; }
        }
        if (!ok) continue;
        const franjas = franjasOcupadas(o.s, ev.ocupacion);
        for (const { vi } of cl.vehs) {
          if (o.vis && !o.vis.has(vi)) continue; // lo impide una indicación
          if (franjas.some((t) => ocupado.has(`${vi}|${t}`))) continue;
          const k = ys.length;
          ys.push({ dir, vi, s: o.s, costo, costoBase: o.costo, ocupacion: ev.ocupacion, ev, ids: cl.ids });
          for (const id of cl.ids) {
            if (!yPorPersona[dir].has(id)) yPorPersona[dir].set(id, []);
            yPorPersona[dir].get(id).push(k);
          }
          for (const t of franjas) {
            const key = `${vi}_${t}`;
            if (!filasTiempo.has(key)) filasTiempo.set(key, []);
            filasTiempo.get(key).push(k);
          }
        }
      }
    }
  }

  const atender = partes.flatMap(({ dir, personas, excluir = new Set() }) => personas.filter((p) => !excluir.has(p.idx)).map((p) => ({ dir, idx: p.idx, u: `u${dir}_${p.idx}` })));
  const lines = [];
  const obj = ys.map((y, k) => [y.costo, `y_${k}`]);
  atender.forEach((a) => obj.push([W.noAtendido, a.u]));
  obj.push([W.balanceChofer, 'Lmax']);
  // Regla "empezar y terminar con todos los vehículos": se elige UNA hora de punta por sentido
  // (z = 1); ningún recorrido sale antes (ingreso) / después (egreso), y cada vehículo sale a esa hora
  // (w) o paga falta_<dir>_<vi>.
  const filasPunta = [];
  const continuas = [];
  const binPunta = [];
  if (CONFIG.TODOS_EN_PUNTAS && conPunta) {
    for (const { dir } of partes) {
      const T = horasDePunta(dir, ys.filter((y) => y.dir === dir).map((y) => y.s));
      if (!T.length) continue;
      const z = T.map((_, i) => `z_${dir}_${i}`);
      binPunta.push(...z);
      filasPunta.push(` pz_${dir}: ${expr(z.map((v) => [1, v]))} = 1`);
      T.forEach((t, i) => {
        // ningún recorrido de este sentido sale antes (IN) / después (OUT) de la hora elegida
        const fuera = ys.map((y, k) => (y.dir === dir && (dir === 'IN' ? y.s < t : y.s > t) ? k : -1)).filter((k) => k >= 0);
        if (fuera.length) filasPunta.push(` pf_${dir}_${i}: ${expr([...fuera.map((k) => [1, `y_${k}`]), [fuera.length, z[i]]])} <= ${fuera.length}`);
      });
      CONFIG.VEHICULOS.forEach((v, vi) => {
        const f = `falta_${dir}_${vi}`;
        const ws = [];
        T.forEach((t, i) => {
          const aEsaHora = ys.map((y, k) => (y.dir === dir && y.vi === vi && y.s === t ? k : -1)).filter((k) => k >= 0);
          if (!aEsaHora.length) return;
          const w = `w_${dir}_${vi}_${i}`;
          ws.push(w);
          continuas.push(w);
          filasPunta.push(` pw_${dir}_${vi}_${i}a: ${w} - ${z[i]} <= 0`);
          filasPunta.push(` pw_${dir}_${vi}_${i}b: ${expr([[1, w], ...aEsaHora.map((k) => [-1, `y_${k}`])])} <= 0`);
        });
        filasPunta.push(` pv_${dir}_${vi}: ${expr([...ws.map((w) => [1, w]), [1, f]])} >= 1`);
        continuas.push(f);
        obj.push([W.vehiculoSinPunta, f]);
      });
    }
  }
  lines.push('Minimize', ` obj: ${expr(obj)}`, 'Subject To');
  for (const a of atender) {
    lines.push(` cub_${a.u}: ${expr([...(yPorPersona[a.dir].get(a.idx) || []).map((k) => [1, `y_${k}`]), [1, a.u]])} = 1`);
  }
  for (const [key, lista] of filasTiempo) {
    if (lista.length > 1) lines.push(` t_${key}: ${expr(lista.map((k) => [1, `y_${k}`]))} <= 1`);
  }
  CONFIG.VEHICULOS.forEach((v, vi) => {
    const t = [[1, 'Lmax']];
    ys.forEach((y, k) => { if (y.vi === vi) t.push([-y.ocupacion, `y_${k}`]); });
    lines.push(` bal_${vi}: ${expr(t)} >= ${fmt(cargaFija[vi] || 0)}`);
  });
  lines.push(...filasPunta);
  lines.push('Bounds', ' 0 <= Lmax <= 3000', ...continuas.map((v) => ` 0 <= ${v} <= 1`), 'Binary');
  const bin = [...ys.map((_, k) => `y_${k}`), ...atender.map((a) => a.u), ...binPunta];
  for (let i = 0; i < bin.length; i += 12) lines.push(' ' + bin.slice(i, i + 12).join(' '));
  lines.push('End');

  const res = highs.solve(lines.join('\n'), { output_flag: false, time_limit: limiteSegundos, mip_rel_gap: gap, ...CONFIG.OPCIONES_HIGHS });
  if (!res.Columns || !['Optimal', 'Time limit reached', 'Target for objective reached'].includes(res.Status) || !Number.isFinite(res.ObjectiveValue)) {
    throw new Error(`El solver terminó sin solución: ${res.Status}. Subí LIMITE_SEGUNDOS_SOLVER en CONFIG.`);
  }
  const elegidas = ys.filter((_, k) => (res.Columns[`y_${k}`] || { Primal: 0 }).Primal > 0.5);
  const out = { estado: res.Status };
  for (const { dir, excluir = new Set() } of partes) {
    out[dir] = {
      elegidas: elegidas.filter((y) => y.dir === dir),
      noAtendidos: [...excluir, ...atender.filter((a) => a.dir === dir && (res.Columns[a.u] || { Primal: 0 }).Primal > 0.5).map((a) => a.idx)],
    };
  }
  return out;
}

/**
 * Personas para rehacer un sentido: la ventana de llegada (IN) o de salida (OUT) se achica a lo que
 * deja una estadía válida con la hora ya fijada en el otro. Quien no tiene hora en el otro (quedó afuera
 * ahí) se achica a lo compatible con las horas que le dan sus recorridos posibles en el otro sentido
 * (rangoOtro), para que la vuelta siguiente lo pueda recuperar: si no, se le elige por ejemplo un egreso
 * a las 16:00 que obliga a llegar 8:45 y su preferencia de ingreso temprano ya no entra nunca.
 */
function personasConPareja(personas, dir, pareja, rangoOtro = new Map()) {
  return personas.map((p) => {
    const otra = pareja.get(p.idx);
    const r = otra !== undefined ? { min: otra, max: otra } : rangoOtro.get(p.idx);
    if (!r) return p;
    const { min, max } = p.estadia;
    if (dir === 'IN') return { ...p, llegada: { ...p.llegada, min: Math.max(p.llegada.min, r.min - max), max: Math.min(p.llegada.max, r.max - min) } };
    return { ...p, salida: { ...p.salida, min: Math.max(p.salida.min, r.min + min), max: Math.min(p.salida.max, r.max + max) } };
  });
}

/** Por persona, la hora más temprana y más tarde (llegada al CET o salida del CET) entre sus opciones */
function rangoDeHoras(dir, clusters) {
  const m = new Map();
  for (const c of clusters) {
    for (const o of c.opts) {
      const t = dir === 'IN' ? o.s + (o.ev || c.ev).D : o.s;
      for (const id of c.ids) {
        const r = m.get(id);
        if (!r) m.set(id, { min: t, max: t });
        else { if (t < r.min) r.min = t; if (t > r.max) r.max = t; }
      }
    }
  }
  return m;
}

/**
 * Arma ingreso y egreso en dos pasos (resolver los dos juntos emparejados por la estadía se vuelve
 * intratable con ventanas anchas, ej. el turno único de la colonia):
 *  1) ingreso y egreso juntos, compartiendo vehículos, sin emparejar la estadía de cada persona
 *     (solo se admiten horas que dejen alguna estadía posible);
 *  2) se fija un sentido y se rehace el otro con rutas candidatas nuevas, exigiendo la estadía y
 *     cobrando cada minuto que se aparta de la jornada. Se prueba fijando cada sentido y se queda el mejor.
 */
async function resolverMILP(ctxIN, ctxOUT, opcionesIN, opcionesOUT, { limiteSegundos, gap, log = () => { } }) {
  const { personas } = ctxIN;
  const ctxDe = { IN: ctxIN, OUT: ctxOUT };
  const W = CONFIG.PESOS;
  const highs = await require('highs')();
  const t0 = Date.now();
  // El armado conjunto es el más difícil (y si se corta por tiempo queda muy malo): se lleva la mitad del tiempo
  const tiempoBase = limiteSegundos / 2;
  const porPaso = limiteSegundos / 6;
  const hora = (y) => (y.dir === 'IN' ? y.s + y.ev.D : y.s); // llegada al CET / salida del CET
  const rangos = { IN: rangoDeHoras('IN', opcionesIN), OUT: rangoDeHoras('OUT', opcionesOUT) };

  const base = resolverSentidos(highs, [
    { dir: 'IN', personas, clusters: opcionesIN },
    { dir: 'OUT', personas, clusters: opcionesOUT },
  ], { limiteSegundos: tiempoBase, gap, conPunta: false }); // la regla de las puntas va en los pasos siguientes (acá lo vuelve muy lento)
  log(`armado conjunto (sin emparejar jornadas): ${base.IN.noAtendidos.length} sin ingreso, ${base.OUT.noAtendidos.length} sin egreso (${base.estado})`);

  // Costo comparable de una solución: personas sin recorrido, rutas y desvío real de la jornada
  const evaluar = (sol) => {
    const llega = new Map();
    const sale = new Map();
    for (const y of sol.IN.elegidas) for (const id of y.ids) llega.set(id, hora(y));
    for (const y of sol.OUT.elegidas) for (const id of y.ids) sale.set(id, hora(y));
    let desvio = 0;
    for (const p of personas) {
      if (p.estadia.objetivo != null && llega.has(p.idx) && sale.has(p.idx)) desvio += Math.abs(sale.get(p.idx) - llega.get(p.idx) - p.estadia.objetivo);
    }
    const sinRecorrido = new Set([...sol.IN.noAtendidos, ...sol.OUT.noAtendidos]).size;
    // cada sentido que le falta a alguien cuenta medio: así una vuelta que lo recupera en un sentido ya mejora
    const sentidosFaltantes = sol.IN.noAtendidos.length + sol.OUT.noAtendidos.length;
    const rutas = [...sol.IN.elegidas, ...sol.OUT.elegidas].reduce((a, y) => a + y.costoBase, 0);
    const sinPunta = vehiculosSinPunta([...sol.IN.elegidas, ...sol.OUT.elegidas]).length;
    return { sinRecorrido, desvio, total: sentidosFaltantes * W.noAtendido / 2 + rutas + W.desvioEstadia * desvio + W.vehiculoSinPunta * sinPunta };
  };

  // Fija el sentido `fijo` de `sol` y rehace el otro con rutas candidatas nuevas. Quien quedó afuera en
  // el sentido fijo se arma igual en el otro (sin pareja), salvo con excluirSinPareja (cierre final).
  const rehacerOtro = (sol, fijo, { excluirSinPareja = false } = {}) => {
    const rehacer = fijo === 'IN' ? 'OUT' : 'IN';
    const f = sol[fijo];
    const pareja = new Map();
    const ocupado = new Set();
    const cargaFija = CONFIG.VEHICULOS.map(() => 0);
    for (const y of f.elegidas) {
      for (const id of y.ids) pareja.set(id, hora(y));
      for (const t of franjasOcupadas(y.s, y.ocupacion)) ocupado.add(`${y.vi}|${t}`);
      cargaFija[y.vi] += y.ocupacion;
    }
    const personas2 = personasConPareja(personas, rehacer, pareja, rangos[fijo]);
    const ctx2 = { ...ctxDe[rehacer], personas: personas2, cache: new Map() };
    const clusters2 = construirOpciones(ctx2, rehacer, generarCandidatos(ctx2, rehacer));
    const excluir = excluirSinPareja ? new Set(f.noAtendidos) : new Set();
    const r = resolverSentidos(highs, [{ dir: rehacer, personas: personas2, clusters: clusters2, pareja, excluir }], { ocupado, cargaFija, limiteSegundos: porPaso, gap });
    return { [fijo]: f, [rehacer]: r[rehacer] };
  };

  // Se parte de fijar cada sentido de la solución base y se alterna (fijo uno, rehago el otro).
  // No se corta en la primera vuelta que no mejora: el sentido que viene de la base no tiene la regla
  // de las puntas, y recién se acomoda cuando le toca rehacerse. Se queda la mejor.
  let mejor = null;
  for (const primero of ['IN', 'OUT']) {
    let sol = rehacerOtro(base, primero);
    let ev = evaluar(sol);
    let actual = sol;
    let fijo = primero === 'IN' ? 'OUT' : 'IN';
    for (let vuelta = 0; vuelta < 4 && (Date.now() - t0) / 1000 < limiteSegundos; vuelta++) {
      actual = rehacerOtro(actual, fijo);
      const evOtra = evaluar(actual);
      if (evOtra.total < ev.total - 1e-6) { sol = actual; ev = evOtra; }
      fijo = fijo === 'IN' ? 'OUT' : 'IN';
    }
    log(`armado partiendo del ${primero === 'IN' ? 'ingreso' : 'egreso'}: ${ev.sinRecorrido} sin recorrido, ${ev.desvio.toFixed(0)} min de jornada apartados en total, costo ${ev.total.toFixed(0)}`);
    if (!mejor || ev.total < mejor.total) mejor = { ...sol, total: ev.total };
  }
  mejor.estado = base.estado;

  // Quien tiene recorrido en un solo sentido no puede quedar así: se rehace ese sentido sin esa persona
  // (rehacer uno puede dejar a alguien nuevo afuera, por eso se repite hasta que cierre)
  for (let i = 0; i < 6; i++) {
    let cambio = false;
    for (const dir of ['IN', 'OUT']) {
      const otro = dir === 'IN' ? 'OUT' : 'IN';
      const faltaEnOtro = new Set(mejor[otro].noAtendidos);
      if (mejor[dir].elegidas.some((y) => y.ids.some((id) => faltaEnOtro.has(id)))) {
        const estado = mejor.estado;
        mejor = { ...rehacerOtro(mejor, otro, { excluirSinPareja: true }), total: mejor.total, estado };
        cambio = true;
      }
    }
    if (!cambio) break;
  }

  // Quien quedó sin recorrido en un sentido tampoco va en el otro: se marca en los dos
  const sinIN = new Set(mejor.IN.noAtendidos);
  const sinOUT = new Set(mejor.OUT.noAtendidos);
  return {
    elegidas: [...mejor.IN.elegidas, ...mejor.OUT.elegidas],
    noAtendidos: { IN: [...sinIN], OUT: [...sinOUT].filter((id) => !sinIN.has(id)) },
    stats: { estado: mejor.estado, objetivo: mejor.total, segundos: (Date.now() - t0) / 1000 },
  };
}

// =======================================================================
// 7) EXPORT
// =======================================================================

function gridDeHoras(rutas = []) {
  const set = new Set();
  for (let m = CONFIG.APERTURA - 60; m <= CONFIG.SALIDA_VEHICULO_MAX; m += 30) set.add(minAHhmm(m));
  rutas.forEach((r) => set.add(minAHhmm(r.horaInicioMin)));
  return [...set].sort();
}

function construirRecorridosYChoferes(rutas) {
  const horas = gridDeHoras(rutas);
  const recorridos = {};
  const choferes = {};
  for (const v of CONFIG.VEHICULOS) {
    recorridos[v.nombre] = {};
    choferes[v.nombre] = {};
    for (const hora of horas) {
      recorridos[v.nombre][hora] = [];
      choferes[v.nombre][hora] = { chofer: '-', auxiliar: '-', vehicleName: v.nombre, time: hora };
    }
  }
  for (const ruta of rutas) {
    const hk = minAHhmm(ruta.horaInicioMin);
    choferes[ruta.vehiculo][hk].duracionCalculada = ruta.duracionMin;
    for (const parada of ruta.paradas) {
      recorridos[ruta.vehiculo][hk].push({
        userID: parada.personaId,
        text: parada.nombre,
        hora: hk,
        inOrOut: ruta.tipo === 'INGRESO' ? 'entra' : 'sale',
        dependencia: parada.conDependencia,
        // Qué dirección de la persona se usa en este sentido (ingreso = donde se la busca, egreso = donde se la deja)
        direccionesIndex: parada.direccion.indice,
        ...(parada.direccion.descripcion ? { direccionesLabel: parada.direccion.descripcion } : {}),
        duracion: ruta.duracionMin,
      });
    }
  }
  return { recorridos, choferes };
}

function construirVehiculosInfo() {
  const info = {};
  for (const v of CONFIG.VEHICULOS) info[v.nombre] = { conDependencia: v.conDependencia, sinDependencia: v.sinDependencia };
  return info;
}

function exportarParaRevision(rutas, extra) {
  const { recorridos, choferes } = construirRecorridosYChoferes(rutas);
  return { recorridos, vehiculosInfo: construirVehiculosInfo(), choferes, revisar: extra };
}

function exportarParaApi(rutas, { nombrePropuesta = CONFIG.NOMBRE_PROPUESTA, tenant = CONFIG.TENANT, actual = false } = {}) {
  const { recorridos, choferes } = construirRecorridosYChoferes(rutas);
  const ahora = new Date();
  return {
    info: { name: nombrePropuesta, actual },
    actual,
    recorridos,
    vehiculosInfo: construirVehiculosInfo(),
    choferes,
    tenant,
    lastUpdate: { _seconds: Math.floor(ahora.getTime() / 1000), _nanoseconds: (ahora.getTime() % 1000) * 1e6 },
  };
}

// =======================================================================
// 8) API
// =======================================================================

async function obtenerPersonas(baseUrl = CONFIG.API_BASE_URL) {
  const url = `${baseUrl.replace(/\/$/, '')}/api/concurrents`;
  const res = await fetch(url);
  if (!res.ok) {
    const texto = await res.text().catch(() => '');
    throw new Error(`GET ${url} -> ${res.status} ${res.statusText}\n${texto}`);
  }
  const body = await res.json();
  if (Array.isArray(body)) return body;
  if (Array.isArray(body.data)) return body.data;
  throw new Error(`La respuesta de ${url} no tiene la forma esperada (array plano o { data: [...] }).`);
}

async function subirPropuesta(payload, baseUrl = CONFIG.API_BASE_URL) {
  const id = crypto.createHash('md5').update(`recorrido${payload.info.name}`).digest('hex');
  const url = `${baseUrl.replace(/\/$/, '')}/api/recorridos/${id}`;
  const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const texto = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`PUT ${url} -> ${res.status} ${res.statusText}\n${texto}`);
  try { return JSON.parse(texto); } catch { return { raw: texto }; }
}

// =======================================================================
// 9) RESOLVER
// =======================================================================

async function resolver(personasCrudas, { preferenciasPorPersona = {}, interjurisdiccionalPorPersona = {}, direccionesElegidas = {}, indicaciones = {}, limiteSegundos = CONFIG.LIMITE_SEGUNDOS_SOLVER, log = () => { } } = {}) {
  if (!CONFIG.CATEGORIAS) throw new Error('Falta elegir el escenario: llamá a aplicarEscenario() antes de resolver().');
  CONFIG.FILTRO_INDICACIONES = crearFiltro(indicaciones);
  const modelo = construirModelo(personasCrudas, preferenciasPorPersona, interjurisdiccionalPorPersona, direccionesElegidas);
  const { personas, descartadas, dependenciaDudosa, preferenciasAplicadas } = modelo;
  const advertencias = [...modelo.advertencias];
  const ctxIN = await crearContexto(personas, 'IN', log);
  const ctxOUT = await crearContexto(personas, 'OUT', log);
  const ctxDe = (dir) => (dir === 'IN' ? ctxIN : ctxOUT);

  const t0 = Date.now();
  const candIN = generarCandidatos(ctxIN, 'IN');
  const candOUT = generarCandidatos(ctxOUT, 'OUT');
  log(`candidatos: ingreso ${candIN.length}, egreso ${candOUT.length}`);
  const opcIN = construirOpciones(ctxIN, 'IN', candIN);
  const opcOUT = construirOpciones(ctxOUT, 'OUT', candOUT);
  log(`rutas factibles tras poda: ingreso ${opcIN.length}, egreso ${opcOUT.length} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);

  const sol = await resolverMILP(ctxIN, ctxOUT, opcIN, opcOUT, { limiteSegundos, gap: CONFIG.GAP_RELATIVO, log });

  const rutasFinales = sol.elegidas.map((y) => {
    const ev = y.ev;
    const tipo = y.dir === 'IN' ? 'INGRESO' : 'EGRESO';
    // INGRESO: orden de recogida (de lejos a cerca). EGRESO: orden de bajada (de cerca a lejos)
    const orden = y.dir === 'IN' ? [...ev.orden].reverse() : ev.orden;
    const viajes = y.dir === 'IN' ? ev.viajeIn : ev.viajeOut;
    const viajePorId = new Map(ev.orden.map((id, i) => [id, viajes[i]]));
    return {
      tipo,
      vehiculo: CONFIG.VEHICULOS[y.vi].nombre,
      horaInicioMin: y.s,
      duracionMin: Math.round(ev.D),
      esperaMin: ev.espera || 0, // minutos que espera antes de la primera parada (primera tanda)
      duracionViajeMin: Math.round(y.dir === 'IN' ? ev.viajeMaxIn : ev.viajeMaxOut),
      llegadaCetMin: y.dir === 'IN' ? Math.round(y.s + ev.D) : undefined,
      paradas: orden.map((id, k) => {
        const p = personas[id];
        // dirección e interjurisdiccional de ESTE sentido (ingreso o egreso)
        const direccion = y.dir === 'IN' ? p.direccionIN : p.direccionOUT;
        const esInterjurisdiccional = y.dir === 'IN' ? p.esInterjIN : p.esInterjOUT;
        return { ...p, direccion, esInterjurisdiccional, ordenParada: k, viajeMin: Math.round(viajePorId.get(id)) };
      }),
    };
  }).sort((a, b) => a.horaInicioMin - b.horaInicioMin);

  for (const { dir, vehiculo, hora } of vehiculosSinPunta(sol.elegidas)) {
    advertencias.push({
      tipo: 'VEHICULO_SIN_PUNTA',
      personas: [],
      detalle: `${vehiculo} no sale con los demás en ${dir === 'IN' ? 'el primer ingreso' : 'el último egreso'} (${minAHhmm(hora)}): no hubo forma de armarlo con las demás reglas.`,
    });
  }

  // diagnóstico de personas sin recorrido
  for (const dir of ['IN', 'OUT']) {
    for (const idx of sol.noAtendidos[dir]) {
      const p = personas[idx];
      const ctx = ctxDe(dir);
      const solo = expandir(ctx, [idx]);
      const ev = evaluarRuta(ctx, solo, dir);
      const posible = horasDeSalida().some((s) => inicioFactible(ctx, dir, ev, s));
      advertencias.push({
        tipo: 'SIN_LUGAR',
        personas: [p.nombre],
        detalle: `Sin recorrido de ${dir === 'IN' ? 'ingreso' : 'egreso'}. ` + (posible
          ? 'Hay horarios posibles para esta persona sola, pero la flota no alcanza (lugares/horarios) con todas las restricciones' + (CONFIG.FILTRO_INDICACIONES ? ', o lo impide alguna indicación guardada.' : '.')
          : 'Sus preferencias horarias no dejan ningún horario posible dentro de las reglas del CET.'),
      });
    }
  }

  // Chequeo legible: horario real de cada persona que tiene restricciones
  const chequeoPreferencias = [];
  const fuera = (v) => v.min > 0 || v.max < 24 * 60;
  const lim = (v) => [v.min > 0 ? `≥ ${minAHhmm(v.min)}` : '', v.max < 24 * 60 ? `≤ ${minAHhmm(v.max)}` : ''].filter(Boolean).join(' y ');
  const marca = (t, v) => (t >= v.min - 1 && t <= v.max + 1 ? '✓' : '✗ INCUMPLE');
  for (const r of rutasFinales) {
    for (const p of r.paradas) {
      if (r.tipo === 'INGRESO' && fuera(p.ventanaIngreso)) {
        const t = r.horaInicioMin + r.duracionMin - p.viajeMin;
        chequeoPreferencias.push(`${p.nombre}: recogida ${lim(p.ventanaIngreso)} -> recogido ${minAHhmm(t)} (ruta sale ${minAHhmm(r.horaInicioMin)}) ${marca(t, p.ventanaIngreso)}`);
      }
      if (r.tipo === 'EGRESO' && fuera(p.ventanaEgreso)) {
        chequeoPreferencias.push(`${p.nombre}: salida del CET ${lim(p.ventanaEgreso)} -> sale ${minAHhmm(r.horaInicioMin)} ${marca(r.horaInicioMin, p.ventanaEgreso)}`);
      }
      if (r.tipo === 'EGRESO' && fuera(p.ventanaLlegada)) {
        const t = r.horaInicioMin + p.viajeMin;
        chequeoPreferencias.push(`${p.nombre}: llegada al destino ${lim(p.ventanaLlegada)} -> llega ${minAHhmm(t)} ${marca(t, p.ventanaLlegada)}`);
      }
    }
  }

  const paraRevision = exportarParaRevision(rutasFinales, { descartadas, dependenciaDudosa, advertencias, preferenciasAplicadas, chequeoPreferencias });
  return {
    rutasFinales,
    paraRevision,
    personas,
    debug: {
      ...sol.stats,
      totalPersonasProcesadas: personas.length,
      totalDescartadas: descartadas.length,
      totalDependenciaDudosa: dependenciaDudosa.length,
      totalAdvertencias: advertencias.length,
      totalRecorridos: rutasFinales.length,
      candidatosIngreso: candIN.length,
      candidatosEgreso: candOUT.length,
    },
  };
}

module.exports = {
  CONFIG,
  aplicarEscenario,
  agruparCasas,
  obtenerMatrizTiempos,
  resolver,
  exportarParaApi,
  obtenerPersonas,
  subirPropuesta,
  construirModelo,
  // internos, para herramientas de diagnóstico (comparar con un armado real, etc.)
  crearContexto,
  evaluarRuta,
  inicioFactible,
  composicion,
  cabeEnVehiculo,
  requiereInter,
};
