// tenants.js
// Dispositivos (tenants) de CIMBRAPP. Todo funciona igual en cada uno; cambia la URL:
//   https://<id>.cimbrapp.online
// Cada dispositivo tiene sus personas y sus recorridos, así que la configuración de cada recorrido
// (data/escenarios/<id>/) guarda a qué dispositivo pertenece, y el recorrido activo es uno por dispositivo.
// Para sumar uno: agregalo a TENANTS.

const fs = require('fs');
const path = require('path');

const TENANTS = [
  { id: 'crianza', nombre: 'Crianza' },
  { id: 'losmirasoles', nombre: 'Los Mirasoles' },
];

const ARCHIVO = path.join(__dirname, 'data', 'tenant_activo.json');
const existeTenant = (id) => TENANTS.some((t) => t.id === id);

function leerTenantActivo() {
  try {
    const { id } = JSON.parse(fs.readFileSync(ARCHIVO, 'utf8'));
    if (existeTenant(id)) return id;
  } catch { /* todavía no se eligió */ }
  return TENANTS[0].id;
}

function guardarTenantActivo(id) {
  if (!existeTenant(id)) throw new Error(`Dispositivo "${id}" no existe`);
  fs.mkdirSync(path.dirname(ARCHIVO), { recursive: true });
  fs.writeFileSync(ARCHIVO, JSON.stringify({ id }, null, 2));
}

/** Datos para conectarse a CIMBRAPP con ese dispositivo */
function datosTenant(id) {
  if (!existeTenant(id)) throw new Error(`Dispositivo "${id}" no existe`);
  return { id, nombre: TENANTS.find((t) => t.id === id).nombre, API_BASE_URL: `https://${id}.cimbrapp.online`, TENANT: id.toUpperCase() };
}

module.exports = { TENANTS, existeTenant, leerTenantActivo, guardarTenantActivo, datosTenant };
