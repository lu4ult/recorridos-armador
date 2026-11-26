// utils.js
// Funciones auxiliares genéricas, sin lógica de negocio del CET. Todo lo
// que es "matemática/geometría de apoyo" y conversión de horarios vive acá.

// ---------------------------------------------------------------------
// Geografía
// ---------------------------------------------------------------------
// No tenemos acceso a una matriz de distancias real (Google Maps / OSRM),
// así que aproximamos todo con distancia en línea recta (haversine) + una
// velocidad promedio urbana. Es una aproximación razonable para clustering
// y para estimar duración de recorridos; si en el futuro se integra un
// motor de ruteo real (ej. OSRM corriendo en Railway), sólo hay que
// reemplazar `travelTimeMin` acá y el resto del programa no cambia.

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/** Distancia entre dos puntos {latitude, longitude} en km */
function haversineKm(a, b) {
  const R = 6371;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);

  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Minutos estimados de traslado puro entre dos puntos (sin contar paradas) */
function travelTimeMin(a, b, velocidadKmh) {
  const km = haversineKm(a, b);
  return (km / velocidadKmh) * 60;
}

/**
 * Duración total estimada de un recorrido dado un array ordenado de
 * paradas (cada una con latitude/longitude). Suma tramos + tiempo fijo
 * de detención por parada (subir/bajar personas).
 */
function estimarDuracionRecorrido(paradasOrdenadas, velocidadKmh, minPorParada) {
  if (paradasOrdenadas.length === 0) return 0;
  let total = paradasOrdenadas.length * minPorParada;
  for (let i = 0; i < paradasOrdenadas.length - 1; i++) {
    total += travelTimeMin(paradasOrdenadas[i], paradasOrdenadas[i + 1], velocidadKmh);
  }
  return total;
}

/** Centroide simple de un conjunto de puntos */
function centroide(puntos) {
  const n = puntos.length;
  const lat = puntos.reduce((s, p) => s + p.latitude, 0) / n;
  const lon = puntos.reduce((s, p) => s + p.longitude, 0) / n;
  return { latitude: lat, longitude: lon };
}

/**
 * Ordena un conjunto de paradas con un nearest-neighbor simple partiendo
 * de un origen dado (por ejemplo, el CET). No es óptimo (para eso haría
 * falta 2-opt/OR-tools) pero da un orden geográficamente razonable y es
 * muy barato de calcular.
 */
function ordenarNearestNeighbor(origen, paradas) {
  const restantes = [...paradas];
  const ordenadas = [];
  let actual = origen;
  while (restantes.length > 0) {
    let mejorIdx = 0;
    let mejorDist = Infinity;
    for (let i = 0; i < restantes.length; i++) {
      const d = haversineKm(actual, restantes[i].direccion);
      if (d < mejorDist) {
        mejorDist = d;
        mejorIdx = i;
      }
    }
    const [elegida] = restantes.splice(mejorIdx, 1);
    ordenadas.push(elegida);
    actual = elegida.direccion;
  }
  return ordenadas;
}

// ---------------------------------------------------------------------
// Horarios (HH:MM <-> minutos desde las 00:00)
// ---------------------------------------------------------------------

function hhmmAMin(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function minAHhmm(min) {
  const m = Math.round(min);
  const h = Math.floor(m / 60) % 24;
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

module.exports = {
  haversineKm,
  travelTimeMin,
  estimarDuracionRecorrido,
  centroide,
  ordenarNearestNeighbor,
  hhmmAMin,
  minAHhmm,
};
