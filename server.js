// server.js
// Servidor chico para configurar preferencias de familias e interjurisdiccional
// desde un front simple, en vez de editar JSON a mano. Sirve una página
// estática (public/index.html) y estos endpoints:
//
//   GET  /api/personas            -> trae la lista de personas desde CIMBRAPP
//                                      (vía la misma obtenerPersonas() que usa el solver),
//                                      con esInterjurisdiccional ya mezclado con el override local
//   GET  /api/preferencias        -> lee data/preferencias.json
//   PUT  /api/preferencias        -> guarda data/preferencias.json completo
//   GET  /api/interjurisdiccional -> lee data/interjurisdiccional.json
//   PUT  /api/interjurisdiccional -> guarda data/interjurisdiccional.json completo
//   GET  /api/ignorados           -> lee data/ignorados.json ({ personaId: true }, solo los que se IGNORAN)
//   PUT  /api/ignorados           -> guarda data/ignorados.json completo
//
// esInterjurisdiccional NO existe en la ficha de CIMBRAPP — es una key que
// agregamos nosotros por afuera. Por eso vive en su propio archivo local
// (data/interjurisdiccional.json, formato { personaId: true, ... }, solo
// se listan los que SÍ lo son) en vez de venir de la API.
//
// Uso: node server.js   (puerto 3800 por defecto, PORT=xxxx para cambiarlo)

const express = require('express');
const fs = require('fs');
const path = require('path');
const { obtenerPersonas } = require('./solver');

const PORT = process.env.PORT || 3800;
const PREFERENCIAS_PATH = path.join(__dirname, 'data', 'preferencias.json');
const INTERJURISDICCIONAL_PATH = path.join(__dirname, 'data', 'interjurisdiccional.json');
const IGNORADOS_PATH = path.join(__dirname, 'data', 'ignorados.json');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function leerJson(rutaArchivo) {
  if (!fs.existsSync(rutaArchivo)) return {};
  try {
    return JSON.parse(fs.readFileSync(rutaArchivo, 'utf8'));
  } catch {
    return {};
  }
}

function guardarJson(rutaArchivo, data) {
  const dataDir = path.dirname(rutaArchivo);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(rutaArchivo, JSON.stringify(data, null, 2));
}

const leerPreferencias = () => leerJson(PREFERENCIAS_PATH);
const guardarPreferencias = (data) => guardarJson(PREFERENCIAS_PATH, data);
const leerInterjurisdiccional = () => leerJson(INTERJURISDICCIONAL_PATH);
const guardarInterjurisdiccional = (data) => guardarJson(INTERJURISDICCIONAL_PATH, data);

// Lista simplificada de personas activas, para pintar la tabla del front.
// Filtra inactivos/bajas igual que el modelo del solver, para no mostrar
// gente a la que no le vas a poder configurar nada de todos modos.
app.get('/api/personas', async (req, res) => {
  try {
    const personas = await obtenerPersonas();
    const interjurisdiccional = leerInterjurisdiccional();
    const simplificadas = personas
      .filter((p) => p.inactivo !== true && (p.baja === null || p.baja === undefined))
      .map((p) => ({
        id: p.id,
        nombre: `${p.lastName || ''} ${p.firstName || ''}`.trim(),
        jornada: p.jornada || '',
        dependencia_real: p.dependencia_real || '',
        esInterjurisdiccional: interjurisdiccional[p.id] === true,
      }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    res.json(simplificadas);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/preferencias', (req, res) => {
  res.json(leerPreferencias());
});

app.put('/api/preferencias', (req, res) => {
  try {
    guardarPreferencias(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/interjurisdiccional', (req, res) => {
  res.json(leerInterjurisdiccional());
});

app.put('/api/interjurisdiccional', (req, res) => {
  try {
    guardarInterjurisdiccional(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/ignorados', (req, res) => {
  res.json(leerJson(IGNORADOS_PATH));
});

app.put('/api/ignorados', (req, res) => {
  try {
    guardarJson(IGNORADOS_PATH, req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Servidor de preferencias en http://localhost:${PORT}`);
});