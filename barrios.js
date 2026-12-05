// barrios.mjs  (Node 18+)
import fs from 'node:fs';

const API = 'https://crianza.cimbrapp.online/api/concurrents';
const CACHE_FILE = './barrios-cache.json';
const cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE)) : {};
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function barrioDe(lat, lon) {
    const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
    if (cache[key]) return cache[key];

    const r = await fetch(
        `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=jsonv2&zoom=16&accept-language=es`,
        { headers: { 'User-Agent': 'cimbrapp-barrios/1.0' } }
    ).then(r => r.json());

    const a = r.address || {};
    const barrio = (a.suburb || a.neighbourhood || a.quarter || a.city_district || '(sin barrio)').toUpperCase();
    cache[key] = barrio;
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
    await sleep(1100); // límite de Nominatim: 1 req/seg
    return barrio;
}

const { data } = await fetch(API).then(r => r.json());

for (const p of data) {
    const nombre = `${p.lastName.toUpperCase()}, ${p.firstName.toLowerCase()}`;
    const dirs = p.direcciones || [];

    if (!dirs.length) {
        console.log(`${nombre}: (sin coordenadas)`);
        continue;
    }

    for (const [i, d] of dirs.entries()) {
        const barrio = await barrioDe(d.latitude, d.longitude);
        const etiqueta = dirs.length > 1 ? ` (${d.description || `dirección ${i + 1}`})` : '';
        console.log(`${nombre}${etiqueta}: ${barrio}`);
    }
}