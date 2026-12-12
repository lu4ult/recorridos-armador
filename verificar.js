// Verificador independiente: recalcula tiempos desde las paradas y chequea las reglas.
// Uso desde index.js: await verificar(rutasFinales)
const { CONFIG, obtenerMatrizTiempos, agruparCasas, jornadaDe } = require('./solver');

const clave = (p) => `${p.latitude.toFixed(5)},${p.longitude.toFixed(5)}`;

async function verificar(rutas, { log = console.log } = {}) {
  const errores = [];
  const err = (m) => errores.push(m);

  // matriz de tiempos entre todos los puntos usados (misma fuente que el solver)
  const puntos = [CONFIG.CET];
  const idx = new Map([[clave(CONFIG.CET), 0]]);
  for (const r of rutas) for (const p of r.paradas) {
    if (!idx.has(clave(p.direccion))) { idx.set(clave(p.direccion), puntos.length); puntos.push(p.direccion); }
  }
  const M = await obtenerMatrizTiempos(puntos);
  const t = (a, b) => M[idx.get(clave(a))][idx.get(clave(b))];
  // "misma casa" (hermanos): mismo criterio que el solver
  const unicas = new Map();
  for (const r of rutas) for (const p of r.paradas) unicas.set(p.personaId, p);
  const listaU = [...unicas.values()];
  const casaIds = agruparCasas(listaU.map((p) => p.direccion));
  const casaDe = new Map(listaU.map((p, i) => [p.personaId, casaIds[i]]));
  const CET = CONFIG.CET;
  const P = CONFIG.SEGUNDOS_POR_PARADA / 60;
  const R = CONFIG.REDONDEO_DURACION_MIN;

  const llegadaCet = {}, salidaCet = {}, ocupPorVeh = {}, personasPorId = {};
  let maxViaje = 0, sumaViaje = 0, nViaje = 0;

  for (const r of rutas) {
    const v = CONFIG.VEHICULOS.find((x) => x.nombre === r.vehiculo);
    const con = r.paradas.filter((p) => p.conDependencia).length, sin = r.paradas.length - con;
    if (con > v.conDependencia || sin > v.sinDependencia) err(`capacidad excedida ${r.tipo} ${r.vehiculo} ${r.horaInicioMin}: ${con}c/${sin}s`);
    if (r.paradas.some((p) => p.esInterjurisdiccional) && !v.esHabilitacionInterjurisdiccional) err('interjurisdiccional en vehículo no habilitado');
    if (r.horaInicioMin % CONFIG.GRILLA_MIN) err(`hora fuera de grilla ${r.horaInicioMin}`);

    // paradas en orden de visita del vehículo
    const llega = [];
    let prev = CET, prevId = null, tt = 0;
    r.paradas.forEach((p, i) => {
      const igual = i > 0 && casaDe.get(prevId) === casaDe.get(p.personaId);
      tt += (i && !igual ? P : 0) + (igual ? 0 : t(prev, p.direccion));
      llega.push(tt); prev = p.direccion; prevId = p.personaId;
    });
    const D0 = Math.ceil((tt + P + t(prev, CET)) / R - 1e-9) * R;
    const E = r.esperaMin || 0; // espera antes de la primera parada (primera tanda del ingreso)
    const D = D0 + E;
    if (Math.abs(D - r.duracionMin) > 1) err(`duración distinta ${r.tipo} ${r.vehiculo} ${r.horaInicioMin}: recalculada ${D} vs ${r.duracionMin}`);

    r.paradas.forEach((p, i) => {
      personasPorId[p.personaId] = p;
      if (r.tipo === 'INGRESO') {
        const viaje = D0 - llega[i];
        llegadaCet[p.personaId] = r.horaInicioMin + D;
        const rec = r.horaInicioMin + E + llega[i];
        if (rec < p.ventanaIngreso.min - 1e-6 || rec > p.ventanaIngreso.max + 1e-6) err(`pref ingreso violada ${p.nombre}`);
        const L = r.horaInicioMin + D;
        if (L < p.llegada.min - 1e-6 || L > p.llegada.max + 1e-6) err(`llegada fuera de ventana ${p.nombre} ${L.toFixed(0)}`);
        maxViaje = Math.max(maxViaje, viaje); sumaViaje += viaje; nViaje++;
        if (viaje > CONFIG.VIAJE_MAX_MIN + 1e-6) err(`viaje ${viaje.toFixed(0)}min > máx (${p.nombre})`);
      } else {
        const viaje = llega[i];
        salidaCet[p.personaId] = r.horaInicioMin;
        if (r.horaInicioMin < p.salida.min || r.horaInicioMin > p.salida.max) err(`salida fuera de ventana ${p.nombre}`);
        if (r.horaInicioMin < p.ventanaEgreso.min || r.horaInicioMin > p.ventanaEgreso.max) err(`pref egreso violada ${p.nombre}`);
        maxViaje = Math.max(maxViaje, viaje); sumaViaje += viaje; nViaje++;
        if (viaje > CONFIG.VIAJE_MAX_MIN + 1e-6) err(`viaje ${viaje.toFixed(0)}min > máx (${p.nombre})`);
      }
    });
    r._ocup = D; // el vehículo está ocupado hasta que vuelve al CET
    (ocupPorVeh[r.vehiculo] = ocupPorVeh[r.vehiculo] || []).push(r);
  }

  // cobertura (ingreso Y egreso) y estadía
  const ids = new Set([...Object.keys(llegadaCet), ...Object.keys(salidaCet)]);
  let cubiertos = 0;
  for (const id of ids) {
    const p = personasPorId[id];
    if (llegadaCet[id] === undefined || salidaCet[id] === undefined) { err(`${p.nombre}: sin ingreso o sin egreso`); continue; }
    cubiertos++;
    const e = jornadaDe(llegadaCet[id], salidaCet[id]); // desde la apertura si llegó antes
    if (e < p.estadia.min - 1e-6 || e > p.estadia.max + 1e-6) err(`estadía ${p.nombre}: ${e.toFixed(0)}min fuera de [${p.estadia.min},${p.estadia.max}]`);
  }

  // misma dirección + misma jornada/turno (hermanos): siempre en el mismo recorrido
  for (const tipo of ['INGRESO', 'EGRESO']) {
    const grupos = new Map();
    for (const r of rutas.filter((x) => x.tipo === tipo)) for (const p of r.paradas) {
      const g = `${casaDe.get(p.personaId)}|${p.categoria}`;
      if (!grupos.has(g)) grupos.set(g, { rutas: new Set(), nombres: [] });
      grupos.get(g).rutas.add(r); grupos.get(g).nombres.push(p.nombre);
    }
    for (const g of grupos.values()) if (g.rutas.size > 1) err(`${tipo}: ${g.nombres.join(' y ')} viven juntos pero van en recorridos distintos`);
  }

  // solapes por vehículo
  for (const [veh, rs] of Object.entries(ocupPorVeh)) {
    rs.sort((a, b) => a.horaInicioMin - b.horaInicioMin);
    for (let i = 1; i < rs.length; i++) {
      const fin = rs[i - 1].horaInicioMin + rs[i - 1]._ocup;
      if (rs[i].horaInicioMin < fin - CONFIG.SOLAPE_TOLERADO_MIN) err(`solape ${veh}: ${rs[i - 1].horaInicioMin}+${rs[i - 1]._ocup} vs ${rs[i].horaInicioMin}`);
    }
  }

  log(`Personas cubiertas en ingreso y egreso: ${cubiertos}`);
  log(`Recorridos: ${rutas.length} (ingreso ${rutas.filter((r) => r.tipo === 'INGRESO').length}, egreso ${rutas.filter((r) => r.tipo === 'EGRESO').length})`);
  log(`Viaje máx: ${maxViaje.toFixed(0)} min; viaje promedio: ${(sumaViaje / Math.max(nViaje, 1)).toFixed(1)} min`);
  for (const [veh, rs] of Object.entries(ocupPorVeh)) log(`  ${veh}: ${rs.length} recorridos, ${rs.reduce((a, r) => a + r._ocup, 0)} min`);
  log(errores.length ? `ERRORES (${errores.length}):\n  ` + errores.slice(0, 30).join('\n  ') : 'VERIFICACIÓN OK: sin violaciones');
  return { errores };
}

module.exports = verificar;
