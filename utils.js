// utils.js
// Funciones auxiliares genéricas, sin lógica de negocio del CET.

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
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Minutos estimados de traslado puro entre dos puntos (sin contar paradas) */
function travelTimeMin(a, b, velocidadKmh) {
  return (haversineKm(a, b) / velocidadKmh) * 60;
}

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

module.exports = { haversineKm, travelTimeMin, hhmmAMin, minAHhmm };