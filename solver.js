// solver.js
// Todo el motor de armado de recorridos en un solo lugar, organizado en
// secciones (buscá los comentarios "// ---" para navegar rápido):
//
//   1) CONFIG        - parámetros de negocio del CET (horarios, vehículos, pesos)
//   2) MODELO         - limpia el array crudo de la API y arma "medios-viaje"
//   3) GREEDY         - arma la solución inicial: clusters + vehículo + horario
//   4) COSTO          - qué tan buena es una solución (menor = mejor)
//   5) BÚSQUEDA LOCAL - mejora la solución greedy moviendo gente entre rutas
//   6) EXPORT         - convierte las rutas al formato que espera el front/API
//   7) API            - habla con CIMBRAPP (GET personas, PUT recorridos)
//   8) RESOLVER        - orquesta todo lo anterior
//
// Funciones auxiliares genéricas (geografía, horarios) están en utils.js.

const crypto = require('crypto');
const {
  haversineKm,
  travelTimeMin,
  estimarDuracionRecorrido,
  ordenarNearestNeighbor,
  hhmmAMin,
  minAHhmm,
} = require('./utils');

// =======================================================================
// 1) CONFIG
// =======================================================================
// Todos los parámetros "de negocio" del CET viven acá. Si mañana cambia
// un horario institucional o la capacidad de un vehículo, se toca solo esto.

const CONFIG = {
  // Horario institucional
  INSTITUCION_INICIO_MIN: 8 * 60, // 08:00 en minutos desde 00:00
  INSTITUCION_FIN_MIN: 16 * 60, // 16:00

  // Tolerancia sobre la duración de jornada (CON+dependencia adentro del CET)
  TOLERANCIA_JORNADA_MIN: 15,

  // Duración de permanencia en el CET según tipo de jornada (en minutos)
  DURACION_JORNADA: {
    SIMPLE: 4 * 60,
    COMPLETA: 7 * 60,
    // APOYO: se ignora por ahora (se filtra en el modelo)
  },

  // Duración preferida / límites de un recorrido (en minutos)
  DURACION_RECORRIDO_IDEAL: 60,
  DURACION_RECORRIDO_MIN: 30,
  DURACION_RECORRIDO_MAX: 90,

  // Estimación de traslado (no tenemos matriz de distancias real / Google
  // Maps, así que aproximamos con velocidad promedio urbana + tiempo fijo
  // por parada, subir o bajar gente).
  VELOCIDAD_KMH: 28,
  MIN_POR_PARADA: 3,

  // Grilla de horarios candidatos donde se puede "abrir" un recorrido.
  SLOTS_INGRESO: Array.from({ length: 20 }, (_, k) => minAHhmm(7 * 60 + k * 15)), // 07:00 a 11:45 (el tope real lo pone la ventana de cada persona, ver construirMediosViaje)
  SLOTS_EGRESO: [
    '11:00', '11:15', '11:30', '11:45',
    '12:00', '12:15', '12:30', '12:45',
    '13:00', '13:15', '13:30', '13:45',
    '14:00', '14:15', '14:30', '14:45',
    '15:00', '15:15', '15:30', '15:45',
    '16:00',
  ],

  // Coordenada aproximada del CET (Santa Rosa, La Pampa) — ajustar a la
  // dirección real de la institución si hace falta más precisión.
  CET: { latitude: -36.6167, longitude: -64.2833 },

  // Vehículos fijos de la flota (capacidad por tipo de asiento).
  // esHabilitacionInterjurisdiccional: solo los vehículos con esta key en
  // true pueden llevar personas marcadas con esInterjurisdiccional (viajan
  // a otros pueblos, requiere una habilitación distinta).
  VEHICULOS: [
    { nombre: 'Minibus 15+1', conDependencia: 2, sinDependencia: 12 },
    { nombre: 'Furgon', conDependencia: 4, sinDependencia: 3 },
    { nombre: 'Minibus 9+1', conDependencia: 1, sinDependencia: 9, esHabilitacionInterjurisdiccional: true },
  ],

  // Pesos de la función de costo (ajustables para "afinar" el comportamiento).
  // Las ventanas horarias (preferencias) NO tienen peso acá: son una
  // restricción dura, se garantizan en el armado, no se puntúan.
  PESOS: {
    duracionRecorrido: 1.0, // qué tanto penaliza alejarse de 60 min
    balanceChofer: 3.0, // penalización por desbalance de horas entre choferes
    ordenCargaDependencia: 2.0, // penalización por no subir/bajar dependencia último/primero
  },

  // API de CIMBRAPP
  API_BASE_URL: process.env.API_BASE_URL || 'https://crianza.cimbrapp.online',
  TENANT: 'CRIANZA',
  NOMBRE_PROPUESTA: 'Propuesta Claude',
};

// =======================================================================
// 2) MODELO
// =======================================================================
// Transforma el array crudo que devuelve la API (con un montón de campos
// médicos/administrativos que no nos importan acá) en la unidad real de
// trabajo del solver: medios-viaje. Cada persona activa y con jornada
// SIMPLE/COMPLETA genera dos medios-viaje ligados entre sí:
//   - INGRESO: de su casa hacia el CET
//   - EGRESO:  del CET hacia su casa
// Están acoplados por la duración de jornada (SIMPLE/COMPLETA) con
// tolerancia de 15 minutos.
//
// Filtra (y reporta, no descarta en silencio):
//   - personas inactivas (inactivo: true) o dadas de baja (baja !== null)
//   - jornada APOYO u otra no contemplada
//   - personas sin ninguna dirección utilizable
// y marca para revisión manual los `dependencia_real` que no sean
// exactamente "CON DEPENDENCIA" / "SIN DEPENDENCIA" (ej. "-", "", etc.),
// tratándolos por defecto como SIN DEPENDENCIA (más conservador en
// espacio) pero avisando explícitamente.

/** Normaliza dependencia_real a boolean + flag de "dudoso" si el valor era raro */
function normalizarDependencia(persona) {
  const valor = (persona.dependencia_real || '').trim().toUpperCase();
  if (valor === 'CON DEPENDENCIA') return { conDependencia: true, dudoso: false };
  if (valor === 'SIN DEPENDENCIA') return { conDependencia: false, dudoso: false };
  return { conDependencia: false, dudoso: true };
}

/** Toma siempre la primera dirección del array */
function direccionPrincipal(persona) {
  const dir = persona.direcciones && persona.direcciones[0];
  if (!dir || typeof dir.latitude !== 'number' || typeof dir.longitude !== 'number') return null;
  return { latitude: dir.latitude, longitude: dir.longitude };
}

/** Búsqueda de preferencias: por id o por "Apellido Nombre" (case-insensitive) */
function buscarPreferencias(persona, preferenciasPorPersona) {
  if (!preferenciasPorPersona) return [];
  if (preferenciasPorPersona[persona.id]) return preferenciasPorPersona[persona.id];
  const nombreCompleto = `${persona.lastName} ${persona.firstName || ''}`.trim().toLowerCase();
  return preferenciasPorPersona[nombreCompleto] || [];
}

/**
 * Las preferencias de horario son OBLIGATORIAS (ya no una sugerencia).
 * Esto las convierte en una ventana horaria [min, max] (en minutos desde
 * las 00:00) para el evento relevante: para INGRESO es la hora de llegada
 * al CET; para EGRESO es la hora de salida del CET. ANTES ajusta el techo,
 * DESPUES ajusta el piso. Sin preferencias, la ventana es todo el día.
 */
function calcularVentana(preferencias, tipo) {
  let min = 0;
  let max = 24 * 60;
  for (const pref of preferencias || []) {
    if (tipo === 'INGRESO' && pref.tipo === 'INGRESO_ANTES') max = Math.min(max, hhmmAMin(pref.valor));
    if (tipo === 'INGRESO' && pref.tipo === 'INGRESO_DESPUES') min = Math.max(min, hhmmAMin(pref.valor));
    if (tipo === 'EGRESO' && pref.tipo === 'EGRESO_ANTES') max = Math.min(max, hhmmAMin(pref.valor));
    if (tipo === 'EGRESO' && pref.tipo === 'EGRESO_DESPUES') min = Math.max(min, hhmmAMin(pref.valor));
  }
  return { min, max };
}

/** Construye los medios-viaje para una persona, o `{ descartada, motivo }` si se descarta */
function construirMediosViaje(persona, preferenciasPorPersona, interjurisdiccionalPorPersona) {
  if (persona.inactivo === true) return { descartada: true, motivo: 'INACTIVO' };
  if (persona.baja !== null && persona.baja !== undefined) return { descartada: true, motivo: 'BAJA' };

  const jornada = (persona.jornada || '').trim().toUpperCase();
  const duracionJornadaMin = CONFIG.DURACION_JORNADA[jornada];
  if (duracionJornadaMin === undefined) {
    return { descartada: true, motivo: `JORNADA_NO_CONTEMPLADA (${persona.jornada || 'vacía'})` };
  }

  const direccion = direccionPrincipal(persona);
  if (!direccion) return { descartada: true, motivo: 'SIN_DIRECCION_UTILIZABLE' };

  const { conDependencia, dudoso } = normalizarDependencia(persona);
  const preferencias = buscarPreferencias(persona, preferenciasPorPersona);
  const nombre = `${persona.lastName} ${persona.firstName || ''}`.trim();

  // Si las preferencias de una misma persona se contradicen entre sí (ej.
  // "ingreso antes de 7:00" + "ingreso después de 8:00"), la ventana da
  // vacía (min > max) y es imposible de cumplir para cualquiera. En vez de
  // bloquear todo el proceso, la ignoramos (ventana = todo el día) y lo
  // reportamos para que se corrija a mano.
  let ventanaIngreso = calcularVentana(preferencias, 'INGRESO');
  let ventanaEgreso = calcularVentana(preferencias, 'EGRESO');
  const contradicciones = [];
  if (ventanaIngreso.min > ventanaIngreso.max) {
    contradicciones.push('INGRESO');
    ventanaIngreso = { min: 0, max: 24 * 60 };
  }
  if (ventanaEgreso.min > ventanaEgreso.max) {
    contradicciones.push('EGRESO');
    ventanaEgreso = { min: 0, max: 24 * 60 };
  }

  // Tope de llegada: la jornada tiene que terminar antes de la salida
  // institucional (16:00). SIMPLE -> llega a las 12:00 como máximo,
  // COMPLETA -> a las 09:00. Va después del chequeo de contradicciones
  // para que nunca se "pierda" por una ventana contradictoria.
  ventanaIngreso = { ...ventanaIngreso, max: Math.min(ventanaIngreso.max, CONFIG.INSTITUCION_FIN_MIN - duracionJornadaMin) };

  const base = {
    personaId: persona.id,
    nombre,
    conDependencia,
    dependenciaDudosa: dudoso,
    jornada,
    duracionJornadaMin,
    direccion,
    preferencias,
    ventanaIngreso,
    ventanaEgreso,
    // esInterjurisdiccional NO existe en la ficha de CIMBRAPP — es una key
    // que agregamos nosotros por afuera (ver data/interjurisdiccional.json,
    // editable desde el front de server.js).
    esInterjurisdiccional: (interjurisdiccionalPorPersona || {})[persona.id] === true,
  };

  return {
    ingreso: { ...base, tipo: 'INGRESO' },
    egreso: { ...base, tipo: 'EGRESO' },
    contradicciones,
  };
}

/**
 * A partir del array crudo de personas, arma:
 *  - ingresos / egresos: medios-viaje listos para el solver
 *  - descartadas: [{ id, nombre, motivo }]
 *  - dependenciaDudosa: [{ id, nombre, valorOriginal }]
 *  - preferenciasContradictorias: [{ id, nombre, tipos }]
 */
function construirModelo(personasCrudas, preferenciasPorPersona = {}, interjurisdiccionalPorPersona = {}) {
  const ingresos = [];
  const egresos = [];
  const descartadas = [];
  const dependenciaDudosa = [];
  const preferenciasContradictorias = [];

  for (const persona of personasCrudas) {
    const mv = construirMediosViaje(persona, preferenciasPorPersona, interjurisdiccionalPorPersona);
    if (mv.descartada) {
      descartadas.push({
        id: persona.id,
        nombre: `${persona.lastName || ''} ${persona.firstName || ''}`.trim(),
        motivo: mv.motivo,
      });
      continue;
    }
    if (mv.ingreso.dependenciaDudosa) {
      dependenciaDudosa.push({ id: persona.id, nombre: mv.ingreso.nombre, valorOriginal: persona.dependencia_real });
    }
    if (mv.contradicciones.length > 0) {
      preferenciasContradictorias.push({ id: persona.id, nombre: mv.ingreso.nombre, tipos: mv.contradicciones });
    }
    ingresos.push(mv.ingreso);
    egresos.push(mv.egreso);
  }

  return { ingresos, egresos, descartadas, dependenciaDudosa, preferenciasContradictorias };
}

// =======================================================================
// 3) GREEDY
// =======================================================================
// Construcción de una solución inicial "razonable", imitando cómo lo
// armarías a mano:
//   1) Agrupar geográficamente a la gente en clusters que quepan en algún
//      vehículo (capacidad + interjurisdiccional) y cuyas ventanas
//      horarias (preferencias, ahora OBLIGATORIAS) sean compatibles entre
//      sí, sin estirar demasiado la duración del recorrido (30-90 min,
//      ideal 60).
//   2) A cada cluster asignarle el vehículo con menos horas acumuladas en
//      el día (nivela la carga de los choferes).
//   3) Elegir, dentro de la ventana horaria obligatoria del cluster, el
//      horario que no pisa otro recorrido ya asignado a ese vehículo.

/** Cuenta cuántos lugares de cada tipo ocupa un cluster */
function composicion(cluster) {
  let conDependencia = 0;
  let sinDependencia = 0;
  for (const p of cluster) {
    if (p.conDependencia) conDependencia++;
    else sinDependencia++;
  }
  return { conDependencia, sinDependencia };
}

/** ¿Alguien del cluster requiere un vehículo con habilitación interjurisdiccional? */
function requiereInterjurisdiccional(cluster) {
  return cluster.some((p) => p.esInterjurisdiccional === true);
}

/** Vehículos que pueden llevar esta composición: capacidad + interjurisdiccional si corresponde */
function vehiculosQueSoportan(comp, requiereInter) {
  return CONFIG.VEHICULOS.filter((v) => {
    const entraEnCapacidad = comp.conDependencia <= v.conDependencia && comp.sinDependencia <= v.sinDependencia;
    const cumpleInterjurisdiccional = !requiereInter || v.esHabilitacionInterjurisdiccional === true;
    return entraEnCapacidad && cumpleInterjurisdiccional;
  });
}

/** Arma un "estado de vehículos" vacío: intervalos ocupados por día, por vehículo */
function nuevoEstadoVehiculos() {
  const estado = {};
  for (const v of CONFIG.VEHICULOS) estado[v.nombre] = { intervalos: [], minutosActivo: 0 };
  return estado;
}

/** ¿Está libre el vehículo en [inicioMin, inicioMin+duracion]? */
function vehiculoLibre(estado, nombreVehiculo, inicioMin, duracionMin) {
  const finMin = inicioMin + duracionMin;
  return estado[nombreVehiculo].intervalos.every((intv) => finMin <= intv.inicio || inicioMin >= intv.fin);
}

function marcarOcupado(estado, nombreVehiculo, inicioMin, duracionMin) {
  const finMin = inicioMin + duracionMin;
  estado[nombreVehiculo].intervalos.push({ inicio: inicioMin, fin: finMin });
  // "minutosActivo" = desde el primer hasta el último recorrido del día
  // (criterio de nivelación: huecos incluidos).
  const intervalos = estado[nombreVehiculo].intervalos;
  const min = Math.min(...intervalos.map((i) => i.inicio));
  const max = Math.max(...intervalos.map((i) => i.fin));
  estado[nombreVehiculo].minutosActivo = max - min;
}

/**
 * Ventana horaria conjunta de un cluster: intersección de las ventanas
 * individuales (calculadas en el modelo a partir de sus preferencias).
 * Si min > max, el grupo tiene ventanas incompatibles entre sí — no
 * pueden viajar juntos en el mismo recorrido, sin importar el vehículo u
 * horario que se elija.
 */
function interseccionVentanas(cluster, tipo) {
  const ventanas = cluster.map((p) => (tipo === 'INGRESO' ? p.ventanaIngreso : p.ventanaEgreso));
  const min = Math.max(...ventanas.map((v) => v.min));
  const max = Math.min(...ventanas.map((v) => v.max));
  return { min, max };
}

/**
 * Duraciones de una ruta ya ordenada (paradas desde la más cercana al CET):
 *  - viajeMin: tramo con pasajeros (CET <-> paradas). Es lo que importa
 *    para el pasajero; se usa para el máximo/ideal de duración.
 *  - circuitoMin: tiempo total del vehículo = viaje + tramo VACÍO entre
 *    el CET y la parada más lejana (INGRESO: ida vacía a buscar al
 *    primero; EGRESO: vuelta vacía después de dejar al último). Es lo
 *    que ocupa al vehículo y lo que define la hora de llegada al CET.
 */
function duraciones(orden) {
  const viaje = estimarDuracionRecorrido([CONFIG.CET, ...orden.map((o) => o.direccion)], CONFIG.VELOCIDAD_KMH, CONFIG.MIN_POR_PARADA);
  const vacio = travelTimeMin(CONFIG.CET, orden[orden.length - 1].direccion, CONFIG.VELOCIDAD_KMH);
  return { viajeMin: Math.round(viaje), circuitoMin: Math.round(viaje + vacio) };
}

function duracionRuta(paradas) {
  const orden = ordenarNearestNeighbor(CONFIG.CET, paradas.map((p) => ({ direccion: p.direccion })));
  return duraciones(orden);
}

/**
 * Elige el slot que no pisa al vehículo y cae dentro de `ventana`
 * (restricción OBLIGATORIA: fuera de ventana, el slot ni se considera).
 * Si se pasa `objetivoMin`, entre los que sí caen en la ventana prioriza
 * el más cercano a ese horario objetivo (usado en EGRESO). Si `ventana`
 * es null, no filtra por horario (se usa solo en el fallback de último
 * recurso cuando la ventana es de verdad imposible de cumplir).
 */
function elegirSlot(slots, vehiculo, estado, duracionMin, tipo, ventana, objetivoMin) {
  let mejor = null;
  let mejorScore = Infinity;

  for (const slot of slots) {
    const inicioMin = hhmmAMin(slot);
    if (!vehiculoLibre(estado, vehiculo.nombre, inicioMin, duracionMin)) continue;

    const horaEvento = tipo === 'INGRESO' ? inicioMin + duracionMin : inicioMin;
    if (ventana && (horaEvento < ventana.min || horaEvento > ventana.max)) continue;

    const distObjetivo = objetivoMin !== undefined ? Math.abs(horaEvento - objetivoMin) : 0;
    if (distObjetivo < mejorScore) {
      mejorScore = distObjetivo;
      mejor = inicioMin;
    }
  }
  return mejor;
}

/** ¿Hay algún slot de la grilla que cumpla la ventana, dada la duración de la ruta? */
function hayHorarioPosible(tipo, ventana, duracionMin) {
  const slots = tipo === 'INGRESO' ? CONFIG.SLOTS_INGRESO : CONFIG.SLOTS_EGRESO;
  return slots.some((slot) => {
    const horaEvento = tipo === 'INGRESO' ? hhmmAMin(slot) + duracionMin : hhmmAMin(slot);
    return horaEvento >= ventana.min && horaEvento <= ventana.max;
  });
}

/**
 * Construye clusters geográficos respetando capacidad, interjurisdiccional,
 * duración máxima, Y AHORA TAMBIÉN la ventana horaria obligatoria: no deja
 * crecer un cluster si el candidato lo dejaría con una ventana imposible
 * de cumplir en conjunto (ventanas que no se solapan entre sí).
 */
function construirClusters(pendientesOriginal, tipo) {
  const pendientes = [...pendientesOriginal];
  const clusters = [];

  while (pendientes.length > 0) {
    // Semilla: la de ventana horaria más ajustada (así las restricciones
    // se garantizan primero); a igualdad, la más lejana al CET (arrastra
    // a los vecinos de su zona)
    let semillaIdx = 0;
    let mejorMax = Infinity;
    let mejorDist = -1;
    for (let i = 0; i < pendientes.length; i++) {
      const d = haversineKm(CONFIG.CET, pendientes[i].direccion);
      const mx = tipo === 'INGRESO' ? pendientes[i].ventanaIngreso.max : pendientes[i].ventanaEgreso.max;
      if (mx < mejorMax || (mx === mejorMax && d > mejorDist)) {
        mejorMax = mx;
        mejorDist = d;
        semillaIdx = i;
      }
    }
    const semilla = pendientes.splice(semillaIdx, 1)[0];
    let cluster = [semilla];

    while (true) {
      let candidatoIdx = -1;
      let mejorDistCandidato = Infinity;
      for (let i = 0; i < pendientes.length; i++) {
        const d = Math.min(...cluster.map((m) => haversineKm(m.direccion, pendientes[i].direccion)));
        if (d < mejorDistCandidato) {
          mejorDistCandidato = d;
          candidatoIdx = i;
        }
      }
      if (candidatoIdx === -1) break;

      const clusterProbable = [...cluster, pendientes[candidatoIdx]];
      const vehiculosFactibles = vehiculosQueSoportan(composicion(clusterProbable), requiereInterjurisdiccional(clusterProbable));
      if (vehiculosFactibles.length === 0) break;

      const dur = duracionRuta(clusterProbable);
      if (dur.viajeMin > CONFIG.DURACION_RECORRIDO_MAX) break;

      const ventana = interseccionVentanas(clusterProbable, tipo);
      if (ventana.min > ventana.max) break; // ventanas horarias incompatibles entre sí, no crece más
      // Además de que las ventanas se solapen, la ruta tiene que poder
      // cumplirlas con su duración (ej. "ingreso antes de 07:15" admite
      // como mucho una ruta de 15 min saliendo a las 07:00).
      if (!hayHorarioPosible(tipo, ventana, dur.circuitoMin)) break;

      cluster = clusterProbable;
      pendientes.splice(candidatoIdx, 1);
    }

    clusters.push(cluster);
  }

  return clusters;
}

/**
 * Parte un cluster en dos mitades por cercanía: ordena por nearest-neighbor
 * desde el CET y corta al medio (una mitad cerca del CET, la otra más
 * lejos). Se usa cuando el cluster entero no encuentra vehículo/horario.
 */
function partirCluster(cluster) {
  const orden = ordenarNearestNeighbor(CONFIG.CET, cluster.map((p) => ({ ...p })));
  const mitad = Math.ceil(orden.length / 2);
  return [orden.slice(0, mitad), orden.slice(mitad)];
}

/**
 * Vehículos candidatos para un cluster ya finalizado, ordenados por
 * balance de carga. Si ninguno soporta la combinación exacta (caso límite
 * de datos, ej. dos interjurisdiccionales con dependencia el mismo día),
 * hace fallback y lo reporta en `advertencias` en vez de romper.
 */
function candidatosVehiculo(cluster, estadoVehiculos, advertencias) {
  const interjurisdiccional = requiereInterjurisdiccional(cluster);
  let vehiculosFactibles = vehiculosQueSoportan(composicion(cluster), interjurisdiccional);

  if (vehiculosFactibles.length === 0) {
    advertencias.push({
      tipo: 'SIN_VEHICULO_FACTIBLE',
      personas: cluster.map((p) => p.nombre),
      detalle: interjurisdiccional
        ? 'Requieren vehículo interjurisdiccional pero superan su capacidad disponible en este cluster.'
        : 'La composición del grupo supera la capacidad de todos los vehículos.',
    });
    vehiculosFactibles = interjurisdiccional
      ? CONFIG.VEHICULOS.filter((v) => v.esHabilitacionInterjurisdiccional === true)
      : [...CONFIG.VEHICULOS];
    if (vehiculosFactibles.length === 0) vehiculosFactibles = [...CONFIG.VEHICULOS];
  }

  return [...vehiculosFactibles].sort((a, b) => estadoVehiculos[a.nombre].minutosActivo - estadoVehiculos[b.nombre].minutosActivo);
}

/** Fase INGRESO: arma clusters, asigna vehículo (balanceado) y slot horario */
function construirIngresos(ingresos, estadoVehiculos, advertencias = []) {
  // Cada jornada se agrupa por separado: COMPLETA tiene tope de llegada a
  // las 09:00 (7 h de jornada), SIMPLE puede llegar hasta las 12:00. Si se
  // mezclan, toda la ruta queda con el tope más exigente. Se asignan
  // primero los grupos con la ventana más ajustada, para que no les
  // saquen los slots tempranos.
  const clusters = ['COMPLETA', 'SIMPLE']
    .flatMap((j) => construirClusters(ingresos.filter((p) => p.jornada === j), 'INGRESO'))
    .sort((a, b) => interseccionVentanas(a, 'INGRESO').max - interseccionVentanas(b, 'INGRESO').max);
  const recorridos = [];

  const cola = [...clusters];
  while (cola.length > 0) {
    const cluster = cola.shift();
    const orden = ordenarNearestNeighbor(CONFIG.CET, cluster.map((p) => ({ ...p })));
    const { viajeMin, circuitoMin: duracionEstim } = duraciones(orden);
    const candidatosOrdenados = candidatosVehiculo(cluster, estadoVehiculos, advertencias);
    const ventana = interseccionVentanas(cluster, 'INGRESO');

    let asignado = null;
    for (const vehiculo of candidatosOrdenados) {
      const inicioMin = elegirSlot(CONFIG.SLOTS_INGRESO, vehiculo, estadoVehiculos, duracionEstim, 'INGRESO', ventana);
      if (inicioMin !== null) {
        asignado = { vehiculo, inicioMin };
        break;
      }
    }

    if (!asignado && cluster.length > 1) {
      // El grupo entero no entra: se parte en dos y se reintenta con cada mitad
      cola.unshift(...partirCluster(cluster));
      continue;
    }

    if (!asignado) {
      // Sin lugar: ningún (vehículo, horario) de la grilla cae dentro de la
      // ventana obligatoria de todo el cluster. No se relaja la ventana ni
      // se empuja fuera de la grilla: se reporta y queda sin asignar.
      advertencias.push({
        tipo: 'SIN_LUGAR',
        personas: cluster.map((p) => p.nombre),
        detalle: `No hubo vehículo/horario libre en la grilla y dentro de la ventana de ingreso (circuito de ${duracionEstim} min, llegada permitida ${minAHhmm(ventana.min)}-${minAHhmm(ventana.max)}, ${composicion(cluster).conDependencia} con dependencia). Quedan sin recorrido de ingreso ni de egreso.`,
      });
      continue;
    }

    marcarOcupado(estadoVehiculos, asignado.vehiculo.nombre, asignado.inicioMin, duracionEstim);

    recorridos.push({
      tipo: 'INGRESO',
      vehiculo: asignado.vehiculo.nombre,
      horaInicioMin: asignado.inicioMin,
      duracionMin: duracionEstim,
      duracionViajeMin: viajeMin,
      llegadaCetMin: asignado.inicioMin + duracionEstim,
      paradas: orden.map((p, idx) => ({ ...p, ordenParada: idx })),
    });
  }

  return recorridos;
}

/** Fase EGRESO: horario objetivo = llegada + duración de jornada (±15 min), dentro de la ventana obligatoria */
function construirEgresos(egresos, llegadasPorPersona, estadoVehiculos, advertencias = []) {
  const egresosConObjetivo = egresos.map((e) => ({
    ...e,
    objetivoMin: llegadasPorPersona[e.personaId] + e.duracionJornadaMin,
  }));

  // Cohortes de horario objetivo cercano (ventana de 30 min) antes de
  // clusterizar geográficamente, para no mezclar gente que sale muy distinto.
  const ordenados = [...egresosConObjetivo].sort((a, b) => a.objetivoMin - b.objetivoMin);
  const cohortes = [];
  let cohorteActual = [];
  for (const e of ordenados) {
    if (cohorteActual.length === 0 || e.objetivoMin - cohorteActual[0].objetivoMin <= 30) {
      cohorteActual.push(e);
    } else {
      cohortes.push(cohorteActual);
      cohorteActual = [e];
    }
  }
  if (cohorteActual.length > 0) cohortes.push(cohorteActual);

  const recorridos = [];

  for (const cohorte of cohortes) {
    const clusters = construirClusters(cohorte, 'EGRESO');

    const cola = [...clusters];
    while (cola.length > 0) {
      const cluster = cola.shift();
      const orden = ordenarNearestNeighbor(CONFIG.CET, cluster.map((p) => ({ ...p })));
      const { viajeMin, circuitoMin: duracionEstim } = duraciones(orden);
      const objetivoPromedio = Math.round(cluster.reduce((s, p) => s + p.objetivoMin, 0) / cluster.length);
      const candidatosOrdenados = candidatosVehiculo(cluster, estadoVehiculos, advertencias);
      const ventana = interseccionVentanas(cluster, 'EGRESO');

      let asignado = null;
      for (const vehiculo of candidatosOrdenados) {
        const inicioMin = elegirSlot(CONFIG.SLOTS_EGRESO, vehiculo, estadoVehiculos, duracionEstim, 'EGRESO', ventana, objetivoPromedio);
        if (inicioMin !== null) {
          asignado = { vehiculo, inicioMin };
          break;
        }
      }

      if (!asignado && cluster.length > 1) {
        cola.unshift(...partirCluster(cluster));
        continue;
      }

      if (!asignado) {
        advertencias.push({
          tipo: 'SIN_LUGAR',
          personas: cluster.map((p) => p.nombre),
          detalle: 'No hubo vehículo/horario libre en la grilla y dentro de la ventana de egreso. Quedan sin recorrido de egreso.',
        });
        continue;
      }

      marcarOcupado(estadoVehiculos, asignado.vehiculo.nombre, asignado.inicioMin, duracionEstim);

      recorridos.push({
        tipo: 'EGRESO',
        vehiculo: asignado.vehiculo.nombre,
        horaInicioMin: asignado.inicioMin,
        duracionMin: duracionEstim,
        duracionViajeMin: viajeMin,
        paradas: orden.map((p, idx) => ({ ...p, ordenParada: idx })),
      });
    }
  }

  return recorridos;
}

// =======================================================================
// 4) COSTO
// =======================================================================
// Traduce los criterios del negocio a un número: cuanto más bajo, mejor
// la solución. Se usa tanto para evaluar el resultado del greedy como
// para guiar la búsqueda local.
//
// Las ventanas horarias (preferencias) NO se puntúan acá: son una
// restricción dura que se garantiza en el armado (greedy) y se revalida
// en cada movimiento de la búsqueda local (ver rutaRespetaVentanas más
// abajo) — igual que la capacidad de los vehículos o la restricción
// interjurisdiccional. Si algo no puede cumplirla ni a la fuerza, queda
// reportado en `advertencias`, no penalizado en el costo.

/** Penaliza que las personas con dependencia no suban última / bajen primera */
function costoOrdenCarga(ruta) {
  const n = ruta.paradas.length;
  const conDep = ruta.paradas.filter((p) => p.conDependencia).length;
  if (conDep === 0) return 0;

  let mal = 0;
  ruta.paradas.forEach((p, idx) => {
    if (!p.conDependencia) return;
    if (ruta.tipo === 'INGRESO') {
      if (idx < n - conDep) mal++; // debería estar entre las últimas `conDep` posiciones
    } else {
      if (idx >= conDep) mal++; // EGRESO: debería estar entre las primeras `conDep` posiciones
    }
  });
  return mal;
}

/** Desbalance = diferencia entre el vehículo con más y el de menos horas activas */
function costoBalanceChofer(rutas) {
  const porVehiculo = {};
  for (const r of rutas) {
    if (!porVehiculo[r.vehiculo]) porVehiculo[r.vehiculo] = { min: Infinity, max: -Infinity };
    const fin = r.horaInicioMin + r.duracionMin;
    porVehiculo[r.vehiculo].min = Math.min(porVehiculo[r.vehiculo].min, r.horaInicioMin);
    porVehiculo[r.vehiculo].max = Math.max(porVehiculo[r.vehiculo].max, fin);
  }
  const minutos = Object.values(porVehiculo).map(({ min, max }) => max - min);
  if (minutos.length === 0) return 0;
  return Math.max(...minutos) - Math.min(...minutos);
}

/** Costo total de una solución (todas las rutas de ingreso + egreso) */
function costoSolucion(rutas) {
  let costo = 0;
  for (const ruta of rutas) {
    costo += CONFIG.PESOS.duracionRecorrido * Math.abs(ruta.duracionViajeMin - CONFIG.DURACION_RECORRIDO_IDEAL);
    costo += CONFIG.PESOS.ordenCargaDependencia * costoOrdenCarga(ruta);
  }
  costo += CONFIG.PESOS.balanceChofer * costoBalanceChofer(rutas);
  return costo;
}

// =======================================================================
// 5) BÚSQUEDA LOCAL
// =======================================================================
// A partir de la solución del greedy, probamos movimientos aleatorios
// (mover a alguien de un recorrido a otro del mismo tipo) y nos quedamos
// con los que mejoran el costo total. Simulated annealing: al principio
// aceptamos algunos movimientos que empeoran un poco (para no quedar
// atrapados en un óptimo local), y esa tolerancia baja con el tiempo.

function vehiculoPorNombre(nombre) {
  return CONFIG.VEHICULOS.find((v) => v.nombre === nombre);
}

/** Capacidad + restricción interjurisdiccional, igual criterio que en el greedy */
function cabeEnVehiculo(paradas, nombreVehiculo) {
  const v = vehiculoPorNombre(nombreVehiculo);
  const conDep = paradas.filter((p) => p.conDependencia).length;
  const sinDep = paradas.length - conDep;
  const entraEnCapacidad = conDep <= v.conDependencia && sinDep <= v.sinDependencia;

  const requiereInter = paradas.some((p) => p.esInterjurisdiccional === true);
  const cumpleInterjurisdiccional = !requiereInter || v.esHabilitacionInterjurisdiccional === true;

  return entraEnCapacidad && cumpleInterjurisdiccional;
}

/**
 * ¿La ruta (ya con su duración recalculada) respeta la ventana horaria
 * obligatoria de TODAS sus paradas? Hace falta revisar esto en cada
 * movimiento porque cambiar quién va en una ruta cambia su duración, y
 * eso corre la hora de evento (llegada al CET en INGRESO, salida en
 * EGRESO) para todos los que ya iban en ella — no solo para quien se
 * mueve.
 */
function rutaRespetaVentanas(ruta) {
  const horaEvento = ruta.tipo === 'INGRESO' ? ruta.horaInicioMin + ruta.duracionMin : ruta.horaInicioMin;
  return ruta.paradas.every((p) => {
    const ventana = ruta.tipo === 'INGRESO' ? p.ventanaIngreso : p.ventanaEgreso;
    return horaEvento >= ventana.min && horaEvento <= ventana.max;
  });
}

/** ¿Las rutas de ese vehículo siguen sin pisarse entre sí? (igual criterio que vehiculoLibre) */
function sinSolapesVehiculo(rutas, nombreVehiculo) {
  const rs = rutas.filter((r) => r.vehiculo === nombreVehiculo).sort((a, b) => a.horaInicioMin - b.horaInicioMin);
  for (let i = 1; i < rs.length; i++) {
    if (rs[i].horaInicioMin < rs[i - 1].horaInicioMin + rs[i - 1].duracionMin) return false;
  }
  return true;
}

function recalcularRuta(ruta) {
  const orden = ordenarNearestNeighbor(CONFIG.CET, ruta.paradas.map((p) => ({ ...p })));
  const { viajeMin, circuitoMin } = duraciones(orden);
  return { ...ruta, paradas: orden.map((p, idx) => ({ ...p, ordenParada: idx })), duracionMin: circuitoMin, duracionViajeMin: viajeMin };
}

function clonarRutas(rutas) {
  return rutas.map((r) => ({ ...r, paradas: r.paradas.map((p) => ({ ...p })) }));
}

/** Intenta mover una persona al azar entre dos rutas del mismo tipo. null si el movimiento no es válido */
function intentarMover(rutas) {
  const idxOrigen = Math.floor(Math.random() * rutas.length);
  const origen = rutas[idxOrigen];
  if (origen.paradas.length <= 1) return null; // no vaciamos una ruta del todo

  const candidatosDestino = rutas.map((r, i) => i).filter((i) => i !== idxOrigen && rutas[i].tipo === origen.tipo);
  if (candidatosDestino.length === 0) return null;
  const idxDestino = candidatosDestino[Math.floor(Math.random() * candidatosDestino.length)];
  const destino = rutas[idxDestino];

  const personaIdx = Math.floor(Math.random() * origen.paradas.length);
  const persona = origen.paradas[personaIdx];

  const paradasDestinoNuevas = [...destino.paradas, persona];
  if (!cabeEnVehiculo(paradasDestinoNuevas, destino.vehiculo)) return null;

  const nuevaOrigen = recalcularRuta({ ...origen, paradas: origen.paradas.filter((_, i) => i !== personaIdx) });
  const nuevaDestino = recalcularRuta({ ...destino, paradas: paradasDestinoNuevas });
  if (nuevaDestino.duracionViajeMin > CONFIG.DURACION_RECORRIDO_MAX) return null;

  // Restricción dura: la ventana horaria de CADA persona en ambas rutas
  // resultantes se tiene que seguir cumpliendo (la duración cambió para
  // las dos, así que la hora de evento también se corrió).
  if (!rutaRespetaVentanas(nuevaOrigen) || !rutaRespetaVentanas(nuevaDestino)) return null;

  const nuevasRutas = [...rutas];
  nuevasRutas[idxOrigen] = nuevaOrigen;
  nuevasRutas[idxDestino] = nuevaDestino;

  // Restricción dura: al cambiar la duración, el vehículo no puede quedar
  // pisado con otra ruta suya.
  if (!sinSolapesVehiculo(nuevasRutas, nuevaOrigen.vehiculo) || !sinSolapesVehiculo(nuevasRutas, nuevaDestino.vehiculo)) return null;

  return nuevasRutas;
}

/** Corre `iteraciones` de simulated annealing. Devuelve la mejor solución encontrada. */
function mejorarSolucion(rutasIniciales, { iteraciones = 800, temperaturaInicial = 50 } = {}) {
  let actual = clonarRutas(rutasIniciales);
  let costoActual = costoSolucion(actual);
  let mejor = actual;
  let mejorCosto = costoActual;

  for (let i = 0; i < iteraciones; i++) {
    const temperatura = temperaturaInicial * (1 - i / iteraciones);
    const candidato = intentarMover(actual);
    if (!candidato) continue;

    const costoCandidato = costoSolucion(candidato);
    const delta = costoCandidato - costoActual;
    const aceptar = delta < 0 || Math.random() < Math.exp(-delta / Math.max(temperatura, 0.01));

    if (aceptar) {
      actual = candidato;
      costoActual = costoCandidato;
      if (costoActual < mejorCosto) {
        mejor = actual;
        mejorCosto = costoActual;
      }
    }
  }

  return { rutas: mejor, costo: mejorCosto };
}

// =======================================================================
// 6) EXPORT
// =======================================================================
// Convierte las rutas al formato que espera el front/API. IMPORTANTE:
// tanto `recorridos` como `choferes` necesitan la MISMA grilla completa
// de horas para cada vehículo, incluso las horas sin nadie asignado
// (recorridos: `[]`, choferes: `{chofer:'-', auxiliar:'-'}`) — el front
// arma una tabla fija y lee `choferes[vehiculo][hora].chofer` sin
// chequear si existe, así que si falta una key explota.

function gridDeHoras() {
  return [...new Set([...CONFIG.SLOTS_INGRESO, ...CONFIG.SLOTS_EGRESO])].sort();
}

function construirRecorridosYChoferes(rutas) {
  const horas = gridDeHoras();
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
    const horaKey = minAHhmm(ruta.horaInicioMin);
    if (!recorridos[ruta.vehiculo][horaKey]) recorridos[ruta.vehiculo][horaKey] = [];
    if (!choferes[ruta.vehiculo][horaKey]) {
      choferes[ruta.vehiculo][horaKey] = { chofer: '-', auxiliar: '-', vehicleName: ruta.vehiculo, time: horaKey };
    }
    choferes[ruta.vehiculo][horaKey].duracionCalculada = ruta.duracionMin;

    for (const parada of ruta.paradas) {
      recorridos[ruta.vehiculo][horaKey].push({
        userID: parada.personaId,
        text: parada.nombre,
        hora: horaKey,
        inOrOut: ruta.tipo === 'INGRESO' ? 'entra' : 'sale',
        dependencia: parada.conDependencia,
        duracion: ruta.duracionMin,
      });
    }
  }

  return { recorridos, choferes };
}

function construirVehiculosInfo() {
  const vehiculosInfo = {};
  for (const v of CONFIG.VEHICULOS) vehiculosInfo[v.nombre] = { conDependencia: v.conDependencia, sinDependencia: v.sinDependencia };
  return vehiculosInfo;
}

/** Shape legible para revisar antes de subir, con las listas de descartados/dudosos/advertencias */
function exportarParaRevision(rutas, { descartadas, dependenciaDudosa, advertencias }) {
  const { recorridos, choferes } = construirRecorridosYChoferes(rutas);
  return {
    recorridos,
    vehiculosInfo: construirVehiculosInfo(),
    choferes,
    revisar: { descartadas, dependenciaDudosa, advertencias },
  };
}

/**
 * Payload EXACTO para PUT /api/recorridos. `nombrePropuesta` define el
 * idHash en el backend (md5("recorrido" + name)): subir de nuevo con el
 * mismo nombre pisa la propuesta anterior en vez de duplicarla.
 */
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
    lastUpdate: {
      _seconds: Math.floor(ahora.getTime() / 1000),
      _nanoseconds: (ahora.getTime() % 1000) * 1e6,
    },
  };
}

// =======================================================================
// 7) API
// =======================================================================
// Todo lo que habla con CIMBRAPP vive acá: traer las personas y subir la
// propuesta. Nada de archivos intermedios.

/** Trae el array de personas desde /api/concurrents (soporta array plano o { data: [...] }) */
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

/**
 * Sube el payload a PUT /api/recorridos/:id. El id es el mismo idHash que
 * antes calculaba el backend: md5("recorrido" + nombre de la propuesta), así
 * que subir con el mismo nombre sigue pisando la propuesta anterior.
 */
async function subirPropuesta(payload, baseUrl = CONFIG.API_BASE_URL) {
  const id = crypto.createHash('md5').update(`recorrido${payload.info.name}`).digest('hex');
  const url = `${baseUrl.replace(/\/$/, '')}/api/recorridos/${id}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const texto = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`PUT ${url} -> ${res.status} ${res.statusText}\n${texto}`);

  try {
    return JSON.parse(texto);
  } catch {
    return { raw: texto };
  }
}

// =======================================================================
// 8) RESOLVER
// =======================================================================
// Orquesta todo lo anterior: modelo -> greedy (ingreso, luego egreso) ->
// búsqueda local -> export.

function resolver(personasCrudas, { preferenciasPorPersona = {}, interjurisdiccionalPorPersona = {}, iteracionesLocalSearch = 800 } = {}) {
  const { ingresos, egresos, descartadas, dependenciaDudosa, preferenciasContradictorias } = construirModelo(
    personasCrudas,
    preferenciasPorPersona,
    interjurisdiccionalPorPersona
  );
  const advertencias = preferenciasContradictorias.map((c) => ({
    tipo: 'PREFERENCIA_CONTRADICTORIA',
    personas: [c.nombre],
    detalle: `Las preferencias de ${c.tipos.join(' y ')} de esta persona se contradicen entre sí (ej. "antes de X" con X anterior a un "después de Y"). Se ignoraron para no bloquear el armado — corregilas en el front de preferencias.`,
  }));

  const estadoVehiculos = nuevoEstadoVehiculos();
  const rutasIngreso = construirIngresos(ingresos, estadoVehiculos, advertencias);

  const llegadasPorPersona = {};
  for (const ruta of rutasIngreso) {
    for (const p of ruta.paradas) llegadasPorPersona[p.personaId] = ruta.llegadaCetMin;
  }

  const egresosConIngreso = egresos.filter((e) => llegadasPorPersona[e.personaId] !== undefined);
  const rutasEgreso = construirEgresos(egresosConIngreso, llegadasPorPersona, estadoVehiculos, advertencias);

  const rutasGreedy = [...rutasIngreso, ...rutasEgreso];
  const costoGreedy = costoSolucion(rutasGreedy);

  const { rutas: rutasFinales, costo: costoFinal } = mejorarSolucion(rutasGreedy, { iteraciones: iteracionesLocalSearch });

  const paraRevision = exportarParaRevision(rutasFinales, { descartadas, dependenciaDudosa, advertencias });

  return {
    rutasFinales, // rutas "crudas" — las necesita exportarParaApi()
    paraRevision, // shape legible con recorridos + listas de descartados/dudosos/advertencias
    debug: {
      costoGreedy,
      costoFinal,
      totalPersonasProcesadas: ingresos.length,
      totalDescartadas: descartadas.length,
      totalDependenciaDudosa: dependenciaDudosa.length,
      totalAdvertencias: advertencias.length,
      totalRecorridos: rutasFinales.length,
    },
  };
}

module.exports = {
  CONFIG,
  resolver,
  exportarParaApi,
  obtenerPersonas,
  subirPropuesta,
};