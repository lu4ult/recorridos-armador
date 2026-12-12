// ajustes.js
// Ajustes puntuales: cambios a mano sobre el ÚLTIMO armado de un escenario, sin volver a armar todo.
// Ej.: "pasá a Villavicencio al ingreso de las 8" -> se la saca del ingreso donde estaba, se la mete en
// el de las 8 (recalculando orden y duración de los dos recorridos) y, si con la nueva llegada su
// egreso ya no le respeta la jornada, también se le busca otro egreso.
//
// Trabaja sobre output/<id>/rutas.json, que guarda index.js en cada armado (personas del modelo +
// recorridos). Nada se guarda hasta confirmar, y nada se sube hasta tocar "Subir".
//
// Ajustes (lo que devuelve Claude a partir del texto):
//   { tipo: 'mover', persona, sentido: 'IN'|'OUT', hora: 'HH:MM', vehiculo|null, nuevo }
//       hora = hora del recorrido destino (la que se ve en CIMBRAPP: cuando sale del CET)
//       nuevo = true para armar un recorrido nuevo a esa hora (si no hay uno)
//   { tipo: 'quitar', persona, sentido: 'IN'|'OUT'|'AMBOS' }
//   { tipo: 'intercambiar', persona, persona2, sentido: 'IN'|'OUT' }

const fs = require('fs');
const path = require('path');
const {
  CONFIG, aplicarEscenario, crearContexto, evaluarRuta, inicioFactible, composicion, cabeEnVehiculo,
  requiereInter, rutaFinal, chequearPreferencias, exportarParaRevision, exportarParaApi, conEspera, jornadasFuera,
  obtenerPropuesta, obtenerPersonas, construirModelo, conservarDeRemoto, choferCargado,
} = require('./solver');
const verificar = require('./verificar');
const { obtenerEscenario } = require('./escenarios');
const { leerReglas, leerDato } = require('./datosEscenario');
const { crearFiltro, pedirJson } = require('./indicaciones');
const { minAHhmm, hhmmAMin } = require('./utils');

// CARPETA_SALIDA: otra carpeta en vez de output/ (para probar sin tocar el armado real)
const carpeta = (id) => path.join(process.env.CARPETA_SALIDA || path.join(__dirname, 'output'), String(id));
const OTRO = { IN: 'OUT', OUT: 'IN' };
const SENTIDO = { IN: 'ingreso', OUT: 'egreso' };

function leerJson(archivo) {
  try { return JSON.parse(fs.readFileSync(archivo, 'utf8')); } catch { return null; }
}

/** Lo que guarda index.js después de cada armado (para poder ajustarlo después) */
function guardarBase(id, { personas, rutasFinales }) {
  const dir = carpeta(id);
  fs.mkdirSync(dir, { recursive: true });
  const datos = {
    fecha: new Date().toISOString(),
    escenario: String(id),
    personas,
    rutas: rutasFinales.map(aGuardada),
    ajustes: [],
  };
  fs.writeFileSync(path.join(dir, 'rutas.json'), JSON.stringify(datos));
}

const aGuardada = (r) => ({ tipo: r.tipo, vehiculo: r.vehiculo, horaInicioMin: r.horaInicioMin, esperaMin: r.esperaMin || 0, ids: r.paradas.map((p) => p.idx) });

// ---------------------------------------------------------------------------------------------
// Estado de trabajo: { rutas: [{ key, dir, vi, s, w, ids }] } + ctx por sentido
// ---------------------------------------------------------------------------------------------

/**
 * Carga el armado a ajustar. La fuente es la propuesta tal como está HOY en CIMBRAPP (con lo que se
 * haya cambiado allá: personas movidas, recorridos reordenados, choferes). rutas.json local solo aporta
 * el modelo de cada persona (direcciones, jornada, ventanas) y la espera de cada recorrido; si falta
 * alguien (o no hay rutas.json), se lo arma con los datos actuales de CIMBRAPP.
 * Si CIMBRAPP no responde, se usa lo último guardado acá (con aviso).
 */
async function cargar(id) {
  const base = leerJson(path.join(carpeta(id), 'rutas.json'));
  const escenario = obtenerEscenario(id);
  aplicarEscenario(escenario, leerReglas(id));
  const avisosCarga = [];

  let remoto = null;
  try {
    remoto = await obtenerPropuesta(escenario.nombrePropuesta);
    if (!remoto) avisosCarga.push('La propuesta todavía no está en CIMBRAPP: el ajuste se hizo sobre lo último armado acá.');
  } catch (err) {
    avisosCarga.push(`No pude leer la propuesta de CIMBRAPP (${err.message}): el ajuste se hizo sobre lo último guardado acá, así que no incluye cambios hechos allá.`);
  }
  if (!remoto && !base) throw new Error('No hay ningún armado para ajustar (ni en CIMBRAPP ni guardado acá). Tocá "Armar y subir" primero.');

  const personas = base ? base.personas.map((p, i) => ({ ...p, idx: i })) : [];
  const idxPorId = new Map(personas.map((p, i) => [String(p.personaId), i]));
  const vehiculoIdx = (nombreV) => {
    const vi = CONFIG.VEHICULOS.findIndex((v) => v.nombre === nombreV);
    if (vi < 0) throw new Error(`El armado usa un vehículo que ya no existe: ${nombreV}`);
    return vi;
  };

  // rutas crudas: { dir, vi, s, w, ids (personaId), remoto (entradas tal cual CIMBRAPP) }
  let crudas;
  if (remoto) {
    crudas = [];
    for (const [nombreV, porHora] of Object.entries(remoto.recorridos || {})) {
      for (const [hh, entradas] of Object.entries(porHora || {})) {
        if (!Array.isArray(entradas) || !entradas.length) continue;
        const vi = vehiculoIdx(nombreV);
        for (const dir of ['IN', 'OUT']) {
          const deEste = entradas.filter((x) => (x.inOrOut === 'entra' ? 'IN' : 'OUT') === dir);
          if (deEste.length) crudas.push({ dir, vi, s: hhmmAMin(hh), w: 0, ids: deEste.map((x) => String(x.userID)), remoto: deEste });
        }
      }
    }
    // la espera (primera tanda del ingreso) no viaja a CIMBRAPP: se toma del armado local si coincide
    const firmaLocal = new Map((base ? base.rutas : []).map((r) => [
      `${r.tipo === 'INGRESO' ? 'IN' : 'OUT'}|${r.vehiculo}|${r.horaInicioMin}|${r.ids.map((i) => String(base.personas[i].personaId)).sort().join(',')}`, r.esperaMin || 0]));
    for (const c of crudas) c.w = firmaLocal.get(`${c.dir}|${CONFIG.VEHICULOS[c.vi].nombre}|${c.s}|${[...c.ids].sort().join(',')}`) || 0;
  } else {
    crudas = base.rutas.map((r) => ({ dir: r.tipo === 'INGRESO' ? 'IN' : 'OUT', vi: vehiculoIdx(r.vehiculo), s: r.horaInicioMin, w: r.esperaMin || 0, ids: r.ids.map((i) => String(base.personas[i].personaId)) }));
  }

  // personas que están en CIMBRAPP pero no en el modelo local (agregadas a mano allá, o sin rutas.json)
  const faltan = [...new Set(crudas.flatMap((c) => c.ids))].filter((pid) => !idxPorId.has(pid));
  if (faltan.length) {
    const todas = await obtenerPersonas();
    const crudasP = todas.filter((p) => faltan.includes(String(p.id)));
    const m = construirModelo(crudasP, leerDato(id, 'preferencias'), leerDato(id, 'interjurisdiccional'), leerDato(id, 'direcciones'), new Set(faltan));
    for (const p of m.personas) {
      idxPorId.set(String(p.personaId), personas.length);
      personas.push({ ...p, idx: personas.length });
    }
    const noSe = faltan.filter((pid) => !idxPorId.has(pid));
    if (noSe.length) {
      const nombreDe = (pid) => {
        for (const c of crudas) for (const x of c.remoto || []) if (String(x.userID) === pid) return x.text;
        return pid;
      };
      const motivo = (pid) => (m.descartadas.find((d) => String(d.id) === pid) || {}).motivo || 'no está en CIMBRAPP como persona activa';
      throw new Error(`En CIMBRAPP hay personas en el recorrido que no puedo ubicar: ${noSe.map((pid) => `${nombreDe(pid)} (${motivo(pid)})`).join(', ')}. Corregilo allá o volvé a armar.`);
    }
  }

  const ctx = { IN: await crearContexto(personas, 'IN'), OUT: await crearContexto(personas, 'OUT') };
  let n = 0;
  const rutas = crudas.map((c) => {
    const r = { key: ++n, dir: c.dir, vi: c.vi, s: c.s, w: c.w, ids: c.ids.map((pid) => idxPorId.get(pid)), remoto: c.remoto || null };
    r.firma = firma(r);
    return r;
  });
  const filtro = crearFiltro(leerDato(id, 'indicaciones'));
  return { id: String(id), escenario, base: base || { escenario: String(id), ajustes: [] }, personas, ctx, filtro, remoto, avisosCarga, blando: false, estado: { rutas, siguiente: n + 1 } };
}

/** Para saber si un recorrido quedó igual que en CIMBRAPP (y respetarle el orden y los datos de allá) */
const firma = (r) => `${r.dir}|${r.vi}|${r.s}|${r.w}|${[...r.ids].sort((a, b) => a - b).join(',')}`;

const clonar = (estado) => ({ rutas: estado.rutas.map((r) => ({ ...r, ids: [...r.ids] })), siguiente: estado.siguiente });

function evDe(T, r) {
  const ev = evaluarRuta(T.ctx[r.dir], r.ids, r.dir);
  return r.w ? conEspera(ev, r.w) : ev;
}
/** IN: llegada al CET; OUT: salida del CET */
const horaCet = (T, r) => (r.dir === 'IN' ? r.s + evDe(T, r).D : r.s);
const rutaDe = (estado, dir, idx) => estado.rutas.find((r) => r.dir === dir && r.ids.includes(idx));
const nombre = (T, idx) => T.personas[idx].nombre;
const vehiculo = (vi) => CONFIG.VEHICULOS[vi].nombre;
const etiqueta = (T, r) => `${SENTIDO[r.dir]} ${minAHhmm(r.s)} ${vehiculo(r.vi)}`;

/** Persona + quienes viven con ella y tienen su misma jornada (viajan siempre juntos) */
function grupo(T, dir, idx) {
  const set = new Set([idx, ...T.ctx[dir].mates[idx]]);
  return [...set];
}

/**
 * Problemas de un recorrido (vacío = está bien). `estado` hace falta para solapes y estadías.
 * sinEstadia: personas a las que no se les mira la jornada (se las acaba de mover y el otro sentido
 * se les acomoda en el paso siguiente).
 */
function revisarRuta(T, estado, r, sinEstadia = null) {
  if (!r.ids.length) return [];
  const out = [];
  const duro = (t) => out.push({ t, duro: true });
  const blando = (t, tipo = 'regla') => out.push({ t, duro: false, tipo });
  // imposible tal como queda (no entran, o el vehículo no llega a volver): a mano se permite como paso
  // intermedio, con aviso fuerte
  const imposible = (t) => out.push({ t, duro: false, tipo: 'imposible' });
  const ev = evDe(T, r);
  const v = CONFIG.VEHICULOS[r.vi];
  const comp = composicion(T.personas, r.ids);
  const inter = requiereInter(T.personas, r.ids, r.dir);
  const et = etiqueta(T, r);
  if (inter && !v.esHabilitacionInterjurisdiccional) duro(`${et}: lleva a alguien interjurisdiccional y ${v.nombre} no está habilitado`);
  if (comp.con > v.conDependencia) imposible(`${et}: no entran ${comp.con} personas con dependencia (lugar para ${v.conDependencia})`);
  if (comp.sin > v.sinDependencia) imposible(`${et}: no entran ${comp.sin} personas sin dependencia (lugar para ${v.sinDependencia})`);
  if (r.s % CONFIG.GRILLA_MIN) blando(`${et}: la hora no cae en la grilla de salidas`);
  if (r.s < CONFIG.SALIDA_VEHICULO_MIN || r.s > CONFIG.SALIDA_VEHICULO_MAX) blando(`${et}: sale fuera de la franja de los vehículos`);
  const viaje = r.dir === 'IN' ? ev.viajeMaxIn : ev.viajeMaxOut;
  if (viaje > CONFIG.VIAJE_MAX_MIN + 1e-9) blando(`${et}: alguien viajaría ${Math.round(viaje)} min (máx. ${CONFIG.VIAJE_MAX_MIN})`);
  if (!inicioFactible(T.ctx[r.dir], r.dir, ev, r.s)) {
    for (let i = 0; i < ev.orden.length; i++) {
      const p = T.personas[ev.orden[i]];
      if (r.dir === 'IN') {
        const llega = r.s + ev.D;
        const rec = r.s + ev.recogida[i];
        if (llega < p.llegada.min - 1e-9 || llega > p.llegada.max + 1e-9) blando(`${p.nombre} llegaría al CET a las ${minAHhmm(llega)} (puede entre ${minAHhmm(p.llegada.min)} y ${minAHhmm(p.llegada.max)})`);
        if (rec < p.ventanaIngreso.min - 1e-9 || rec > p.ventanaIngreso.max + 1e-9) blando(`${p.nombre}: la recogida a las ${minAHhmm(rec)} no cumple su preferencia`);
      } else {
        const baja = r.s + ev.viajeOut[i];
        if (r.s < p.salida.min || r.s > p.salida.max) blando(`${p.nombre} saldría del CET a las ${minAHhmm(r.s)} (puede entre ${minAHhmm(p.salida.min)} y ${minAHhmm(p.salida.max)})`);
        if (r.s < p.ventanaEgreso.min || r.s > p.ventanaEgreso.max) blando(`${p.nombre}: salir a las ${minAHhmm(r.s)} no cumple su preferencia`);
        if (baja < p.ventanaLlegada.min - 1e-9 || baja > p.ventanaLlegada.max + 1e-9) blando(`${p.nombre}: llegar a su casa a las ${minAHhmm(baja)} no cumple su preferencia`);
      }
    }
    if (r.s + ev.ocupacion > CONFIG.FIN_VEHICULO_MAX + 1e-9) blando(`${et}: el vehículo volvería después de las ${minAHhmm(CONFIG.FIN_VEHICULO_MAX)}`);
  }
  // solapes con los otros recorridos del mismo vehículo
  const fin = r.s + ev.ocupacion;
  for (const o of estado.rutas) {
    if (o === r || o.vi !== r.vi || !o.ids.length) continue;
    const finO = o.s + evDe(T, o).ocupacion;
    const pisa = o.s >= r.s ? o.s < fin - CONFIG.SOLAPE_TOLERADO_MIN : r.s < finO - CONFIG.SOLAPE_TOLERADO_MIN;
    if (pisa) {
      // el que sale primero todavía no volvió al CET cuando sale el otro
      const [pri, finPri, seg] = o.s >= r.s ? [r, fin, o] : [o, finO, r];
      const dur = finPri - pri.s;
      imposible(`el ${etiqueta(T, pri)} tarda ${dur} min y vuelve al CET a las ${minAHhmm(finPri)}, pero el ${etiqueta(T, seg)} (mismo vehículo) sale a las ${minAHhmm(seg.s)}`);
    }
  }
  // estadía de cada uno (si tiene recorrido en el otro sentido)
  const hc = horaCet(T, r);
  for (const idx of r.ids) {
    if (sinEstadia && sinEstadia.has(idx)) continue;
    const otra = rutaDe(estado, OTRO[r.dir], idx);
    if (!otra) continue;
    const ho = horaCet(T, otra);
    const e = r.dir === 'IN' ? ho - hc : hc - ho;
    const p = T.personas[idx];
    if (e < p.estadia.min - 1e-9 || e > p.estadia.max + 1e-9) blando(`${p.nombre} se quedaría ${(e / 60).toFixed(2).replace('.', ',')} h en el CET (su jornada pide entre ${(p.estadia.min / 60).toFixed(2).replace('.', ',')} y ${(p.estadia.max / 60).toFixed(2).replace('.', ',')} h)`, 'jornada');
  }
  return out;
}

/** Todo lo que no cumple el recorrido (textos) */
const problemasRuta = (T, estado, r, sinEstadia = null) => revisarRuta(T, estado, r, sinEstadia).map((x) => x.t);
/** Lo que nunca se permite, ni a mano: vehículo sin habilitación interjurisdiccional */
const problemasDuros = (T, estado, r, sinEstadia = null) => revisarRuta(T, estado, r, sinEstadia).filter((x) => x.duro).map((x) => x.t);
/** Lo que impide aceptar una opción: en modo normal, cualquier problema; en modo a mano (T.blando), solo los duros */
const malos = (T, estado, r, sinEstadia = null) => (T.blando ? problemasDuros : problemasRuta)(T, estado, r, sinEstadia);

const problemasTodos = (T, estado) => estado.rutas.flatMap((r) => problemasRuta(T, estado, r));

/** Avisos (no bloquean): recorridos que no cumplen alguna indicación guardada */
function avisosIndicaciones(T, estado, tocadas) {
  if (!T.filtro) return [];
  const out = [];
  for (const r of estado.rutas) {
    if (!tocadas.has(r.key) || !r.ids.length) continue;
    const { prohibido, incumple } = T.filtro({ dir: r.dir, personaIds: r.ids.map((i) => String(T.personas[i].personaId)), inicio: r.s, horaCet: horaCet(T, r), vehiculo: vehiculo(r.vi) });
    if (incumple.length) out.push(`El ${etiqueta(T, r)} no cumple: ${incumple.map((t) => `«${t}»`).join(', ')}.`);
    if (prohibido) out.push(`El ${etiqueta(T, r)} rompe una indicación OBLIGATORIA (igual se puede guardar: es un ajuste a mano).`);
  }
  return out;
}

/**
 * Acomoda la hora (y la espera) de un recorrido que cambió de gente, buscando que quede bien.
 * IN: se trata de que siga llegando al CET a la misma hora (así no se mueve la jornada de nadie).
 * OUT: se trata de que siga saliendo a la misma hora.
 * Devuelve true si encontró una hora sin problemas.
 */
function acomodarHora(T, estado, r, { objetivo, horas = null, sinEstadia = null } = {}) {
  if (!r.ids.length) return true;
  const g = CONFIG.GRILLA_MIN;
  const s0 = r.s;
  const w0 = r.w;
  const base = evaluarRuta(T.ctx[r.dir], r.ids, r.dir);
  // "Empezar y terminar con todos los vehículos": no sacar un recorrido de la primera tanda de ingresos
  // (o de la última de egresos) ni ponerlo antes / después que los demás
  const otras = estado.rutas.filter((x) => x !== r && x.dir === r.dir && x.ids.length).map((x) => x.s);
  const punta = otras.length ? (r.dir === 'IN' ? Math.min(...otras) : Math.max(...otras)) : null;
  const rompePunta = (s) => CONFIG.TODOS_EN_PUNTAS && punta != null
    && ((s0 === punta && s !== punta) || (r.dir === 'IN' ? s < punta : s > punta));
  const opciones = [];
  const ss = horas || [-3, -2, -1, 0, 1, 2].map((k) => s0 + k * g);
  const ws = r.dir === 'IN' ? Array.from({ length: Math.floor(CONFIG.ESPERA_MAX_MIN / 5) + 1 }, (_, k) => k * 5) : [0];
  for (const s of ss) {
    for (const w of ws) {
      const hc = r.dir === 'IN' ? s + base.D + w : s;
      const puntaje = (objetivo != null ? Math.abs(hc - objetivo) * 2 : 0) + Math.abs(s - s0) + w * 0.2 + (rompePunta(s) ? 1000 : 0);
      opciones.push({ s, w, puntaje });
    }
  }
  opciones.sort((a, b) => a.puntaje - b.puntaje);
  for (const o of opciones) {
    r.s = o.s; r.w = o.w;
    if (!problemasRuta(T, estado, r, sinEstadia).length) return true;
  }
  if (T.blando) {
    // a mano: si no hay hora que cumpla todo, la más cercana a lo pedido sin nada imposible (que no
    // entren o superposiciones); y si tampoco, la hora pedida igual (paso intermedio), con aviso
    for (const o of opciones) {
      r.s = o.s; r.w = o.w;
      if (!revisarRuta(T, estado, r, sinEstadia).some((x) => x.duro || x.tipo === 'imposible')) return true;
    }
    for (const o of opciones) {
      r.s = o.s; r.w = o.w;
      if (!problemasDuros(T, estado, r, sinEstadia).length) return true;
    }
  }
  r.s = s0; r.w = w0;
  return false;
}

/** Saca a un grupo de su recorrido en `dir` (si tiene) y reacomoda ese recorrido. Devuelve el recorrido o null */
function sacar(T, estado, dir, gr) {
  const r = rutaDe(estado, dir, gr[0]);
  if (!r) return null;
  const objetivo = horaCet(T, r);
  r.ids = r.ids.filter((i) => !gr.includes(i));
  if (r.ids.length) acomodarHora(T, estado, r, { objetivo });
  else estado.rutas = estado.rutas.filter((x) => x !== r);
  return r;
}

/** Mete un grupo en un recorrido existente y lo reacomoda manteniendo su hora en el CET */
function meter(T, estado, r, gr, { sinEstadia = null } = {}) {
  const objetivo = r.ids.length ? horaCet(T, r) : null;
  r.ids = [...new Set([...r.ids, ...gr])];
  return acomodarHora(T, estado, r, { objetivo, sinEstadia });
}

/** Recorrido nuevo en `dir`, vehículo vi, cerca de la hora s (o de las horas que se pasen) */
function nuevoRecorrido(T, estado, dir, vi, gr, { horas, objetivo, sinEstadia = null }) {
  const r = { key: estado.siguiente++, dir, vi, s: horas[0], w: 0, ids: [...gr] };
  estado.rutas.push(r);
  if (acomodarHora(T, estado, r, { horas, objetivo, sinEstadia })) return r;
  estado.rutas = estado.rutas.filter((x) => x !== r);
  return null;
}

/** Horas de la grilla en la franja de los vehículos */
function grilla() {
  const out = [];
  for (let s = CONFIG.SALIDA_VEHICULO_MIN; s <= CONFIG.SALIDA_VEHICULO_MAX; s += CONFIG.GRILLA_MIN) out.push(s);
  return out;
}

/** Minutos de vehículo que ocupa todo el armado (para elegir la opción más barata) */
const ocupacionTotal = (T, estado) => estado.rutas.reduce((a, r) => a + (r.ids.length ? evDe(T, r).ocupacion : 0), 0);

/** Qué tan lejos de su jornada ideal queda cada persona del grupo */
function desvioJornada(T, estado, gr) {
  let d = 0;
  for (const idx of gr) {
    const a = rutaDe(estado, 'IN', idx);
    const b = rutaDe(estado, 'OUT', idx);
    if (a && b && T.personas[idx].estadia.objetivo != null) d += Math.abs(horaCet(T, b) - horaCet(T, a) - T.personas[idx].estadia.objetivo);
  }
  return d;
}

/**
 * Le busca recorrido en `dir` a un grupo que no lo tiene o al que el suyo ya no le sirve (la jornada no
 * cierra con el otro sentido). Prueba todos los recorridos existentes y, si no, uno nuevo.
 * Devuelve el estado nuevo o null.
 */
function recolocar(T, estado, dir, gr, { evitar = null } = {}) {
  const actual = rutaDe(estado, dir, gr[0]);
  if (actual && !problemasRuta(T, estado, actual).length) return estado; // ya está bien
  const mejores = [];
  const base = clonar(estado);
  sacar(T, base, dir, gr);
  const otra = rutaDe(base, OTRO[dir], gr[0]);
  // ideal: que la jornada le quede como corresponde
  const p = T.personas[gr[0]];
  let ideal = null;
  if (otra && p.estadia.objetivo != null) ideal = dir === 'OUT' ? horaCet(T, otra) + p.estadia.objetivo : horaCet(T, otra) - p.estadia.objetivo;
  const intentar = (fn) => {
    const e = clonar(base);
    const r = fn(e);
    if (!r) return;
    const tocadas = e.rutas.filter((x) => x.ids.some((i) => gr.includes(i)) || x.key === r.key);
    if (tocadas.some((x) => malos(T, e, x).length)) return;
    const puntaje = ocupacionTotal(T, e) + desvioJornada(T, e, gr) * 2 + (r.esNueva ? 60 : 0)
      + (avisosIndicaciones(T, e, new Set([r.key])).length ? 500 : 0);
    mejores.push({ e, puntaje });
  };
  for (const r0 of base.rutas.filter((x) => x.dir === dir && x.key !== evitar)) {
    intentar((e) => {
      const r = e.rutas.find((x) => x.key === r0.key);
      return meter(T, e, r, gr) ? r : null;
    });
  }
  const horas = ideal != null
    ? grilla().filter((s) => Math.abs((dir === 'IN' ? s + 45 : s) - ideal) <= 90).sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))
    : grilla();
  CONFIG.VEHICULOS.forEach((_, vi) => {
    intentar((e) => {
      const r = nuevoRecorrido(T, e, dir, vi, gr, { horas, objetivo: ideal });
      if (r) r.esNueva = true;
      return r;
    });
  });
  if (!mejores.length) return null;
  mejores.sort((a, b) => a.puntaje - b.puntaje);
  return mejores[0].e;
}

/** Después de tocar un sentido, que el otro le siga cerrando la jornada a cada uno del grupo */
function sinBlando(T, fn) {
  const antes = T.blando;
  T.blando = false;
  try { return fn(); } finally { T.blando = antes; }
}

function arreglarOtroSentido(T, estado, dir, gr) {
  let e = estado;
  const otro = OTRO[dir];
  const vistos = new Set();
  for (const idx of gr) {
    if (vistos.has(idx)) continue;
    const g2 = grupo(T, otro, idx);
    g2.forEach((i) => vistos.add(i));
    const r = rutaDe(e, otro, idx);
    const tieneEste = rutaDe(e, dir, idx);
    if (!tieneEste) continue;
    if (r && !problemasRuta(T, e, r).length) continue;
    // primero, que le cierre todo; a mano (T.blando), si no se puede, lo que menos reglas rompa
    // a mano (T.blando), si no hay forma, el otro sentido queda como estaba (puede ser un paso intermedio)
    const nuevo = sinBlando(T, () => recolocar(T, e, otro, g2));
    if (!nuevo && T.blando) continue;
    if (!nuevo) return { error: `No encontré un ${SENTIDO[otro]} para ${g2.map((i) => nombre(T, i)).join(' y ')} que le respete la jornada con el ${SENTIDO[dir]} nuevo.` };
    e = nuevo;
  }
  return { estado: e };
}

// ---------------------------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------------------------

function idxDe(T, personaId) {
  const i = T.personas.findIndex((p) => String(p.personaId) === String(personaId));
  if (i < 0) throw new Error('Esa persona no está en este armado (puede que no cuente en este recorrido o que se haya descartado).');
  return i;
}

function mover(T, estado, aj) {
  const dir = aj.sentido === 'OUT' ? 'OUT' : 'IN';
  const idx = idxDe(T, aj.persona);
  const gr = grupo(T, dir, idx);
  if (!aj.hora) throw new Error('Falta a qué hora es el recorrido de destino.');
  const hora = hhmmAMin(aj.hora);
  const vi = aj.vehiculo ? CONFIG.VEHICULOS.findIndex((v) => v.nombre === aj.vehiculo) : -1;
  if (aj.vehiculo && vi < 0) throw new Error(`No existe el vehículo "${aj.vehiculo}".`);
  const actual = rutaDe(estado, dir, idx);
  const destinos = estado.rutas.filter((r) => r.dir === dir && r.s === hora && (vi < 0 || r.vi === vi) && r !== actual);
  if (actual && actual.s === hora && (vi < 0 || actual.vi === vi)) throw new Error(`${nombre(T, idx)} ya va en el ${etiqueta(T, actual)}.`);

  const intentos = [];
  const sinEstadia = new Set(gr);
  for (const d of destinos) intentos.push((e) => { const r = e.rutas.find((x) => x.key === d.key); return meter(T, e, r, gr, { sinEstadia }) ? r : { fallo: r }; });
  if (!destinos.length || aj.nuevo) {
    const vs = vi >= 0 ? [vi] : CONFIG.VEHICULOS.map((_, k) => k);
    for (const v of vs) intentos.push((e) => nuevoRecorrido(T, e, dir, v, gr, { horas: [hora], objetivo: null, sinEstadia }) || { fallo: { key: -1, dir, vi: v, s: hora, w: 0, ids: [...gr] } });
  }

  const resultados = [];
  const fallas = [];
  for (const intento of intentos) {
    const e = clonar(estado);
    sacar(T, e, dir, gr);
    const r = intento(e);
    if (r.fallo) {
      const f = r.fallo;
      const tmp = clonar(e);
      if (f.key === -1) tmp.rutas.push({ ...f, key: tmp.siguiente++ });
      else { const x = tmp.rutas.find((y) => y.key === f.key); x.ids = [...new Set([...x.ids, ...gr])]; }
      const x = f.key === -1 ? tmp.rutas[tmp.rutas.length - 1] : tmp.rutas.find((y) => y.key === f.key);
      fallas.push(`En el ${etiqueta(T, x)}: ${malos(T, tmp, x, sinEstadia).slice(0, 3).join('; ') || 'no hay forma de acomodar el horario'}`);
      continue;
    }
    const arr = arreglarOtroSentido(T, e, dir, gr);
    if (arr.error) { fallas.push(arr.error); continue; }
    resultados.push({ e: arr.estado, puntaje: ocupacionTotal(T, arr.estado) + desvioJornada(T, arr.estado, gr) * 2 });
  }
  if (!resultados.length) {
    const donde = destinos.length ? '' : ` No hay ningún ${SENTIDO[dir]} a las ${aj.hora}${vi >= 0 ? ` en ${aj.vehiculo}` : ''}, así que probé armar uno nuevo.`;
    throw new Error(`No pude pasar a ${nombre(T, idx)} al ${SENTIDO[dir]} de las ${aj.hora}.${donde} ${[...new Set(fallas)].join(' ')}`.trim());
  }
  resultados.sort((a, b) => a.puntaje - b.puntaje);
  const elegido = resultados[0].e;
  const quedo = rutaDe(elegido, dir, idx);
  if (quedo && quedo.s !== hora) {
    // no pudo quedar a la hora pedida: explicar por qué
    const prueba = clonar(elegido);
    const x = rutaDe(prueba, dir, idx);
    x.s = hora;
    const motivo = problemasDuros(T, prueba, x, new Set(gr))[0] || problemasRuta(T, prueba, x, new Set(gr))[0];
    (T.notas = T.notas || []).push(`${nombre(T, idx)} quedó en el ${etiqueta(T, quedo)} y no a las ${aj.hora}${motivo ? `: a esa hora, ${motivo.charAt(0).toLowerCase()}${motivo.slice(1)}` : ''}.`);
  }
  return elegido;
}

function quitar(T, estado, aj) {
  const e = clonar(estado);
  const dirs = aj.sentido === 'AMBOS' || !aj.sentido ? ['IN', 'OUT'] : [aj.sentido];
  const idx = idxDe(T, aj.persona);
  let alguno = false;
  for (const dir of dirs) {
    const gr = grupo(T, dir, idx);
    if (sacar(T, e, dir, gr)) alguno = true;
  }
  if (!alguno) throw new Error(`${nombre(T, idx)} no tiene recorrido para sacar.`);
  return e;
}

function intercambiar(T, estado, aj) {
  const dir = aj.sentido === 'OUT' ? 'OUT' : 'IN';
  const a = idxDe(T, aj.persona);
  const b = idxDe(T, aj.persona2);
  let e = clonar(estado);
  const ra = rutaDe(e, dir, a);
  const rb = rutaDe(e, dir, b);
  if (!ra || !rb) throw new Error(`Para intercambiar, ${nombre(T, a)} y ${nombre(T, b)} tienen que tener ${SENTIDO[dir]}.`);
  if (ra === rb) throw new Error(`${nombre(T, a)} y ${nombre(T, b)} ya van en el mismo ${SENTIDO[dir]}.`);
  const ga = grupo(T, dir, a);
  const gb = grupo(T, dir, b);
  const oa = horaCet(T, ra);
  const ob = horaCet(T, rb);
  ra.ids = [...ra.ids.filter((i) => !ga.includes(i)), ...gb];
  rb.ids = [...rb.ids.filter((i) => !gb.includes(i)), ...ga];
  const sinEstadia = new Set([...ga, ...gb]);
  for (const [r, obj] of [[ra, oa], [rb, ob]]) {
    if (!acomodarHora(T, e, r, { objetivo: obj, sinEstadia })) {
      throw new Error(`No se puede intercambiar: ${malos(T, e, r, sinEstadia).slice(0, 3).join('; ') || 'no hay forma de acomodar los horarios de los dos recorridos'}`);
    }
  }
  for (const g of [ga, gb]) {
    const arr = arreglarOtroSentido(T, e, dir, g);
    if (arr.error) throw new Error(arr.error);
    e = arr.estado;
  }
  return e;
}

const APLICAR = { mover, quitar, intercambiar };

/** Texto legible de qué cambió entre dos estados (por persona y por recorrido) */
function diferencias(T, antes, despues) {
  const lineas = [];
  const desc = (e, dir, idx) => {
    const r = rutaDe(e, dir, idx);
    if (!r) return 'sin recorrido';
    const hc = horaCet(T, r);
    return `${minAHhmm(r.s)} ${vehiculo(r.vi)} (${dir === 'IN' ? 'llega' : 'sale'} ${minAHhmm(hc)})`;
  };
  const conCambio = new Set();
  T.personas.forEach((p, idx) => {
    for (const dir of ['IN', 'OUT']) {
      const ra = rutaDe(antes, dir, idx);
      const rb = rutaDe(despues, dir, idx);
      if ((ra && ra.key) !== (rb && rb.key)) conCambio.add(idx);
    }
  });
  for (const idx of conCambio) {
    const partes = ['IN', 'OUT'].map((dir) => {
      const a = desc(antes, dir, idx);
      const b = desc(despues, dir, idx);
      return a === b ? null : `${SENTIDO[dir]} ${a} → ${b}`;
    }).filter(Boolean);
    if (partes.length) lineas.push(`${nombre(T, idx)}: ${partes.join('; ')}`);
  }
  // recorridos que cambiaron de horario (afecta a quienes ya iban)
  for (const rb of despues.rutas) {
    const ra = antes.rutas.find((x) => x.key === rb.key);
    if (!ra) { lineas.push(`Recorrido nuevo: ${etiqueta(T, rb)} (${rb.dir === 'IN' ? 'llega' : 'sale'} ${minAHhmm(horaCet(T, rb))}) con ${rb.ids.map((i) => nombre(T, i)).join(', ')}`); continue; }
    const cambios = [];
    if (ra.s !== rb.s) cambios.push(`ahora sale a las ${minAHhmm(rb.s)}`);
    if (rb.dir === 'IN' && horaCet(T, ra) !== horaCet(T, rb)) cambios.push(`llega a las ${minAHhmm(horaCet(T, rb))} (antes ${minAHhmm(horaCet(T, ra))})`);
    if (cambios.length) lineas.push(`${etiqueta(T, ra)}: ${cambios.join(', ')}`);
  }
  for (const ra of antes.rutas) if (!despues.rutas.find((x) => x.key === ra.key)) lineas.push(`Se elimina el ${etiqueta(T, ra)} (quedó vacío)`);
  return lineas;
}

const aRutasFinales = (T, estado) => estado.rutas
  .filter((r) => r.ids.length)
  .map((r) => rutaFinal(T.personas, r.dir, r.vi, r.s, evDe(T, r)))
  .sort((a, b) => a.horaInicioMin - b.horaInicioMin);

/**
 * Aplica una lista de ajustes (todos o ninguno) sobre el último armado. No guarda nada.
 * Devuelve { cambios, avisos, errores, guardable, estado (para confirmar) }.
 */
async function probar(id, ajustes) {
  const T = await cargar(id);
  const inicial = T.estado;
  const aplicar = () => {
    T.notas = [];
    let e = inicial;
    for (const aj of ajustes) {
      const fn = APLICAR[aj.tipo];
      if (!fn) throw new Error(`No sé hacer el ajuste "${aj.tipo}".`);
      e = fn(T, e, aj);
    }
    return e;
  };
  // Primero, cumpliendo todas las reglas. Si no se puede, a mano: se permite romper jornadas, horarios y
  // preferencias (con aviso), porque puede ser un paso intermedio. Lo imposible (capacidad, habilitación
  // interjurisdiccional, un vehículo en dos recorridos a la vez) nunca.
  let e;
  try {
    e = aplicar();
  } catch (errEstricto) {
    T.blando = true;
    try {
      e = aplicar();
    } catch {
      throw errEstricto;
    }
    T.porQueNo = errEstricto.message;
  }
  const antes = new Set(problemasTodos(T, inicial));
  const nuevos = e.rutas.flatMap((r) => revisarRuta(T, e, r)).filter((x) => !antes.has(x.t));
  const tocadas = new Set(e.rutas.filter((r) => {
    const a = inicial.rutas.find((x) => x.key === r.key);
    return !a || a.s !== r.s || a.w !== r.w || a.ids.join() !== r.ids.join();
  }).map((r) => r.key));
  const avisos = [...T.avisosCarga, ...(T.notas || [])];
  if (T.porQueNo) avisos.push(`Cumpliendo todas las reglas no se podía: ${T.porQueNo}`);
  const graves = [...new Set(nuevos.filter((x) => x.tipo === 'imposible').map((x) => x.t))];
  if (graves.length) avisos.push(`OJO: así como queda NO se puede hacer (${graves.join('; ')}). Se guarda igual como paso intermedio: corregilo con otro ajuste antes de que se use.`);
  const rotas = [...new Set(nuevos.filter((x) => !x.duro && x.tipo !== 'imposible').map((x) => x.t))];
  if (rotas.length) avisos.push(`Para hacerlo hubo que salirse de las reglas (se puede guardar igual, es un ajuste a mano): ${rotas.join('; ')}.`);
  avisos.push(...avisosIndicaciones(T, e, tocadas));
  // verificación independiente (la misma que corre después de cada armado): bloquea solo lo imposible
  const silencio = () => { };
  const imposible = (m) => /^interjurisdiccional/.test(m);
  const vAntes = new Set((await verificar(aRutasFinales(T, inicial), { log: silencio })).errores);
  const vDespues = (await verificar(aRutasFinales(T, e), { log: silencio })).errores.filter((x) => !vAntes.has(x) && imposible(x));
  const errores = [...new Set(nuevos.filter((x) => x.duro).map((x) => x.t)), ...vDespues];
  return { cambios: diferencias(T, inicial, e), avisos, errores, guardable: errores.length === 0, T, estado: e };
}

/** Recorridos que hoy no cumplen alguna regla (jornadas aparte, que tienen su propio aviso) */
function fueraDeRegla(T, estado) {
  const out = [];
  for (const r of estado.rutas) {
    const graves = revisarRuta(T, estado, r).filter((x) => x.tipo === 'imposible').map((x) => x.t);
    if (graves.length) out.push({ tipo: 'AJUSTE_IMPOSIBLE', personas: [], detalle: `${etiqueta(T, r)}: ${graves.join('; ')}` });
    const blandos = revisarRuta(T, estado, r).filter((x) => !x.duro && x.tipo !== 'jornada' && x.tipo !== 'imposible').map((x) => x.t);
    if (blandos.length) out.push({ tipo: 'FUERA_DE_REGLA', personas: [], detalle: `${etiqueta(T, r)}: ${blandos.join('; ')}` });
  }
  return out;
}

/**
 * Lo que se sube: la propuesta de CIMBRAPP tal como está, cambiando solo los recorridos que tocó el
 * ajuste. Los demás quedan idénticos (orden de paradas, direcciones, duración) y se conservan chofer y
 * auxiliar de cada horario (si un recorrido cambió de hora, se lleva su chofer y auxiliar).
 */
function armarPayload(T, estado, rutasFinales) {
  const nuevo = exportarParaApi(rutasFinales, { nombrePropuesta: CONFIG.NOMBRE_PROPUESTA, tenant: CONFIG.TENANT, actual: false });
  const R = T.remoto;
  if (!R) return nuevo;
  const sentido = (x) => (x.inOrOut === 'entra' ? 'IN' : 'OUT');
  for (const r of estado.rutas) {
    if (!r.remoto || !r.ids.length || firma(r) !== r.firma) continue;
    const v = CONFIG.VEHICULOS[r.vi].nombre;
    const hh = minAHhmm(r.s);
    const lista = (nuevo.recorridos[v] = nuevo.recorridos[v] || {})[hh] || [];
    nuevo.recorridos[v][hh] = [...lista.filter((x) => sentido(x) !== r.dir), ...r.remoto];
    const ch = R.choferes && R.choferes[v] && R.choferes[v][hh];
    if (ch && ch.duracionCalculada != null && nuevo.choferes[v] && nuevo.choferes[v][hh]) nuevo.choferes[v][hh].duracionCalculada = ch.duracionCalculada;
  }
  const datosChofer = choferCargado;
  conservarDeRemoto(nuevo, R);
  // recorridos que cambiaron de hora o de vehículo: se llevan chofer y auxiliar si el lugar nuevo no tiene
  for (const r of estado.rutas) {
    if (!r.remoto || !r.ids.length) continue;
    const [, viO, sO] = r.firma.split('|');
    const vO = CONFIG.VEHICULOS[Number(viO)].nombre;
    const hO = minAHhmm(Number(sO));
    const v = CONFIG.VEHICULOS[r.vi].nombre;
    const hh = minAHhmm(r.s);
    if (vO === v && hO === hh) continue;
    const viejo = datosChofer(R.choferes && R.choferes[vO] && R.choferes[vO][hO]);
    const n = nuevo.choferes[v] && nuevo.choferes[v][hh];
    if (viejo && n && !datosChofer(n)) Object.assign(n, { chofer: viejo.chofer, auxiliar: viejo.auxiliar });
  }
  return nuevo;
}

/** Guarda el armado ajustado (rutas.json + los archivos de revisión y para la API). No sube nada. */
async function guardar(id, { T, estado }, { texto, cambios }) {
  const dir = carpeta(id);
  const rutasFinales = aRutasFinales(T, estado);
  const revision = leerJson(path.join(dir, 'recorridos_revision.json')) || { revisar: {} };
  const revisar = revision.revisar || {};
  // quién quedó sin recorrido ahora
  const conIN = new Set();
  const conOUT = new Set();
  for (const r of estado.rutas) for (const i of r.ids) (r.dir === 'IN' ? conIN : conOUT).add(i);
  const sinLugar = [];
  T.personas.forEach((p, i) => {
    if (conIN.has(i) && conOUT.has(i)) return;
    const previo = (revisar.advertencias || []).find((a) => a.tipo === 'SIN_LUGAR' && a.personas.includes(p.nombre));
    sinLugar.push(previo || { tipo: 'SIN_LUGAR', personas: [p.nombre], detalle: `Sin recorrido de ${conIN.has(i) ? 'egreso' : 'ingreso'}: quedó así por un ajuste puntual.` });
  });
  const advertencias = [
    ...(revisar.advertencias || []).filter((a) => !['SIN_LUGAR', 'VEHICULO_SIN_PUNTA', 'JORNADA_FUERA', 'FUERA_DE_REGLA', 'AJUSTE_IMPOSIBLE'].includes(a.tipo)),
    ...sinLugar,
    ...jornadasFuera(rutasFinales),
    ...fueraDeRegla(T, estado),
    ...vehiculosSinPunta(T, estado),
  ];
  const nuevaRevision = exportarParaRevision(rutasFinales, { ...revisar, advertencias, chequeoPreferencias: chequearPreferencias(rutasFinales) });
  fs.writeFileSync(path.join(dir, 'recorridos_revision.json'), JSON.stringify(nuevaRevision, null, 2));
  const payload = armarPayload(T, estado, rutasFinales);
  fs.writeFileSync(path.join(dir, 'recorridos_api_payload.json'), JSON.stringify(payload, null, 2));
  const base = {
    ...T.base,
    fecha: T.base.fecha || new Date().toISOString(),
    personas: T.personas,
    rutas: rutasFinales.map(aGuardada),
    // para no pisar al subir cambios que se hagan en CIMBRAPP después de este ajuste
    remotoLastUpdate: T.remoto ? T.remoto.lastUpdate || null : null,
    ajustes: [...(T.base.ajustes || []), { fecha: new Date().toISOString(), texto, cambios }],
  };
  fs.writeFileSync(path.join(dir, 'rutas.json'), JSON.stringify(base));
  const { errores } = await verificar(rutasFinales, { log: () => { } });
  const anterior = leerJson(path.join(dir, 'ultimo_armado.json')) || {};
  const resumen = {
    ...anterior,
    fecha: new Date().toISOString(),
    nombrePropuesta: CONFIG.NOMBRE_PROPUESTA,
    personas: T.personas.length,
    cubiertas: [...conIN].filter((i) => conOUT.has(i)).length,
    recorridos: { total: rutasFinales.length, ingreso: rutasFinales.filter((r) => r.tipo === 'INGRESO').length, egreso: rutasFinales.filter((r) => r.tipo === 'EGRESO').length },
    verificacion: errores,
    ajustes: base.ajustes.length,
    subida: { estado: 'pendiente' },
  };
  fs.writeFileSync(path.join(dir, 'ultimo_armado.json'), JSON.stringify(resumen, null, 2));
  return resumen;
}

/** Igual que en el armado: vehículos que no están en el primer ingreso o en el último egreso */
function vehiculosSinPunta(T, estado) {
  if (!CONFIG.TODOS_EN_PUNTAS) return [];
  const out = [];
  for (const dir of ['IN', 'OUT']) {
    const rs = estado.rutas.filter((r) => r.dir === dir && r.ids.length);
    if (!rs.length) continue;
    const t = dir === 'IN' ? Math.min(...rs.map((r) => r.s)) : Math.max(...rs.map((r) => r.s));
    CONFIG.VEHICULOS.forEach((v, vi) => {
      if (!rs.some((r) => r.vi === vi && r.s === t)) {
        out.push({ tipo: 'VEHICULO_SIN_PUNTA', personas: [], detalle: `${v.nombre} no sale con los demás en ${dir === 'IN' ? 'el primer ingreso' : 'el último egreso'} (${minAHhmm(t)}).` });
      }
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Claude: texto -> ajustes
// ---------------------------------------------------------------------------------------------

const ESQUEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['entendi', 'pregunta', 'ajustes'],
  properties: {
    entendi: { type: 'string', description: 'Qué entendiste, en una o dos oraciones, con voseo' },
    pregunta: { type: ['string', 'null'], description: 'Si el pedido es ambiguo (ej. hay dos recorridos posibles), la pregunta para aclararlo; si no, null' },
    ajustes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['tipo', 'persona', 'persona2', 'sentido', 'hora', 'vehiculo', 'nuevo'],
        properties: {
          tipo: { type: 'string', enum: ['mover', 'quitar', 'intercambiar'] },
          persona: { type: 'string', description: 'id de la persona' },
          persona2: { type: ['string', 'null'], description: 'id de la otra persona (solo intercambiar)' },
          sentido: { type: 'string', enum: ['IN', 'OUT', 'AMBOS'] },
          hora: { type: ['string', 'null'], description: 'HH:MM: hora del recorrido destino (cuando sale del CET), solo mover' },
          vehiculo: { type: ['string', 'null'], description: 'nombre exacto del vehículo destino, o null si da igual' },
          nuevo: { type: 'boolean', description: 'true si hay que armar un recorrido nuevo a esa hora' },
        },
      },
    },
  },
};

function instrucciones() {
  return `Sos parte de un programa que arma los recorridos de transporte de un centro de día (el CET) para personas con discapacidad. Ya hay un armado hecho, y quien coordina te pide un ajuste puntual sobre ese armado. Tu tarea es traducir el pedido a ajustes concretos. No los aplicás vos: el programa los aplica, recalcula tiempos y verifica las reglas.

Ajustes posibles:
- mover: pasar a una persona a otro recorrido de ingreso (IN) o de egreso (OUT). "hora" es la hora del recorrido destino tal como figura (la hora en que el vehículo sale del CET). Si el pedido nombra el vehículo, ponelo; si no, null. Si pide armar un recorrido nuevo, o no existe ninguno a esa hora y el pedido da a entender que hay que crearlo, nuevo = true. El otro sentido de esa persona lo acomoda el programa solo: no lo agregues como otro ajuste, salvo que el pedido diga algo explícito sobre él.
- quitar: sacar a una persona de su recorrido (sentido IN, OUT o AMBOS).
- intercambiar: cambiar de lugar a dos personas entre sus recorridos del mismo sentido.

Cuando el pedido nombra una hora ("el ingreso de las 8"), usá la lista de recorridos para ubicar a cuál se refiere: normalmente es la hora de salida del CET, pero si no hay ninguno que salga a esa hora y sí uno que llega al CET a esa hora, es ese (poné su hora de salida). Si hay más de uno posible y el pedido no alcanza para decidir, dejá ajustes vacío y hacé la pregunta. Usá siempre los ids de la lista de personas. Escribí en español rioplatense con voseo, con lenguaje respetuoso: decí "personas", nunca "concurrentes" ni "chicos".`;
}

async function interpretarAjuste(id, texto) {
  const T = await cargar(id);
  const linea = (r) => `- ${SENTIDO[r.dir]} | sale ${minAHhmm(r.s)} | ${vehiculo(r.vi)} | ${r.dir === 'IN' ? `llega al CET ${minAHhmm(horaCet(T, r))}` : `vuelve ${minAHhmm(r.s + evDe(T, r).D)}`} | ${r.ids.map((i) => nombre(T, i)).join(', ')}`;
  const rutas = [...T.estado.rutas].sort((a, b) => (a.dir === b.dir ? a.s - b.s : a.dir === 'IN' ? -1 : 1));
  const conIN = new Set(); const conOUT = new Set();
  for (const r of T.estado.rutas) for (const i of r.ids) (r.dir === 'IN' ? conIN : conOUT).add(i);
  const sin = T.personas.map((p, i) => (!conIN.has(i) || !conOUT.has(i) ? `${p.nombre} (${!conIN.has(i) ? 'sin ingreso' : ''}${!conIN.has(i) && !conOUT.has(i) ? ' y ' : ''}${!conOUT.has(i) ? 'sin egreso' : ''})` : null)).filter(Boolean);
  const contenido = `Recorrido (escenario): ${T.escenario.titulo}
Vehículos: ${CONFIG.VEHICULOS.map((v) => v.nombre).join(', ')}. Los recorridos salen cada ${CONFIG.GRILLA_MIN} min.

Recorridos del armado actual:
${rutas.map(linea).join('\n')}

Personas sin recorrido: ${sin.join(', ') || 'ninguna'}

Personas (id | nombre | jornada):
${T.personas.map((p) => `${p.personaId} | ${p.nombre} | ${p.categoria}`).join('\n')}

Pedido de quien coordina:
${texto}`;
  const out = await pedirJson({ system: instrucciones(), contenido, esquema: ESQUEMA });
  const nombrePorId = Object.fromEntries(T.personas.map((p) => [String(p.personaId), p.nombre]));
  out.ajustes = (out.ajustes || []).map((a) => ({ ...a, legible: describirAjuste(a, nombrePorId) }));
  return out;
}

function describirAjuste(a, nombrePorId) {
  const n = (id) => nombrePorId[String(id)] || id;
  const sentido = { IN: 'ingreso', OUT: 'egreso', AMBOS: 'ingreso y egreso' }[a.sentido] || a.sentido;
  if (a.tipo === 'mover') return `Pasar a ${n(a.persona)} al ${sentido} de las ${a.hora}${a.vehiculo ? ` (${a.vehiculo})` : ''}${a.nuevo ? ', en un recorrido nuevo' : ''}`;
  if (a.tipo === 'quitar') return `Sacar a ${n(a.persona)} del ${sentido}`;
  if (a.tipo === 'intercambiar') return `Intercambiar a ${n(a.persona)} y ${n(a.persona2)} en el ${sentido}`;
  return a.tipo;
}

module.exports = { guardarBase, interpretarAjuste, probar, guardar, describirAjuste };
