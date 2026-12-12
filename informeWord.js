// informeWord.js
// Arma documentos de Word (.docx) sin dependencias: un .docx es un zip con unos XML adentro.
// Se usa para "Descargar en Word" de la sección Jornadas en CIMBRAPP.

const zlib = require('zlib');

// ---------------------------------------------------------------------------------------------
// Zip mínimo (sin comprimir: los XML son chicos)
// ---------------------------------------------------------------------------------------------

function zip(archivos) {
  const partes = [];
  const central = [];
  let offset = 0;
  for (const { nombre, contenido } of archivos) {
    const n = Buffer.from(nombre, 'utf8');
    const datos = Buffer.isBuffer(contenido) ? contenido : Buffer.from(contenido, 'utf8');
    const crc = zlib.crc32(datos) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // versión
    local.writeUInt16LE(0x0800, 6); // nombres en UTF-8
    local.writeUInt16LE(0, 8); // sin comprimir
    local.writeUInt32LE(0, 10); // hora/fecha
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(datos.length, 18);
    local.writeUInt32LE(datos.length, 22);
    local.writeUInt16LE(n.length, 26);
    local.writeUInt16LE(0, 28);
    partes.push(local, n, datos);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10);
    c.writeUInt32LE(0, 12);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(datos.length, 20);
    c.writeUInt32LE(datos.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += local.length + n.length + datos.length;
  }
  const tamCentral = central.reduce((a, b) => a + b.length, 0);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(archivos.length, 8);
  fin.writeUInt16LE(archivos.length, 10);
  fin.writeUInt32LE(tamCentral, 12);
  fin.writeUInt32LE(offset, 16);
  return Buffer.concat([...partes, ...central, fin]);
}

// ---------------------------------------------------------------------------------------------
// docx
// ---------------------------------------------------------------------------------------------

const xml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Un tramo de texto: { t, negrita, color, tam (en medios puntos) } */
const run = ({ t, negrita = false, color = null, tam = null }) => `<w:r><w:rPr>${negrita ? '<w:b/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}${tam ? `<w:sz w:val="${tam}"/><w:szCs w:val="${tam}"/>` : ''}</w:rPr><w:t xml:space="preserve">${xml(t)}</w:t></w:r>`;

/** Párrafo: { runs, estilo: 'titulo'|'subtitulo'|'grupo'|'item'|'normal' } */
function parrafo({ runs, estilo = 'normal' }) {
  const pPr = {
    titulo: '<w:spacing w:after="120"/>',
    subtitulo: '<w:spacing w:after="240"/>',
    grupo: '<w:keepNext/><w:spacing w:before="280" w:after="100"/>',
    item: '<w:ind w:left="360" w:hanging="240"/><w:spacing w:after="60"/>',
    normal: '<w:spacing w:after="120"/>',
  }[estilo];
  return `<w:p><w:pPr>${pPr}</w:pPr>${runs.map(run).join('')}</w:p>`;
}

function docx(parrafos) {
  const documento = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${parrafos.map(parrafo).join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const estilos = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="es-AR"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`;
  return zip([
    {
      nombre: '[Content_Types].xml',
      contenido: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
    },
    {
      nombre: '_rels/.rels',
      contenido: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      nombre: 'word/_rels/document.xml.rels',
      contenido: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    },
    { nombre: 'word/document.xml', contenido: documento },
    { nombre: 'word/styles.xml', contenido: estilos },
  ]);
}

// ---------------------------------------------------------------------------------------------
// Informe de jornadas (mismos grupos y textos que la sección del front)
// ---------------------------------------------------------------------------------------------

const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
const duracion = (m) => {
  const h = Math.floor(m / 60);
  const r = Math.round(m % 60);
  return r ? `${h} h ${r} min` : `${h} h`;
};

// mismos textos que el front (motivoLegible)
const MOTIVOS = {
  INACTIVO: 'Inactiva en CIMBRAPP',
  BAJA: 'Dada de baja en CIMBRAPP',
  SIN_DIRECCION_UTILIZABLE: 'No tiene una dirección con ubicación en el mapa',
};
const motivo = (m) => MOTIVOS[m]
  || String(m).replace(/^TURNO_NO_CONTEMPLADO/, 'Turno que el armado no contempla').replace(/^JORNADA_NO_CONTEMPLADA/, 'Jornada que el armado no contempla').replace(/^DIRECCION_ELEGIDA_INVALIDA/, 'Dirección elegida inválida');

function textoPersona(p) {
  const det = p.llega != null && p.sale != null ? ` (llega ${hm(p.llega)}, sale ${hm(p.sale)})` : '';
  const ideal = p.objetivo != null ? duracion(p.objetivo) : '';
  const permite = p.min != null ? `entre ${duracion(p.min)} y ${duracion(p.max)}` : '';
  return {
    OK: `jornada de ${duracion(p.jornada || 0)}${det}`,
    CORTA: `jornada de ${duracion(p.jornada || 0)}${det} en vez de ${ideal}: más corta de lo que permiten las reglas (${permite})`,
    LARGA: `jornada de ${duracion(p.jornada || 0)}${det} en vez de ${ideal}: más larga de lo que permiten las reglas (${permite})`,
    SIN_INGRESO: `tiene egreso (${p.egreso}) pero no ingreso`,
    SIN_EGRESO: `tiene ingreso (${p.ingreso}, llega ${p.llega != null ? hm(p.llega) : '?'}) pero no egreso`,
    SIN_RECORRIDO: 'sin ingreso ni egreso',
    NO_CUENTA: `está en la propuesta${p.ingreso ? ` (ingreso ${p.ingreso})` : ''}${p.egreso ? ` (egreso ${p.egreso})` : ''} pero no cuenta en este recorrido`,
  }[p.estado] || p.estado;
}

/** d = lo que devuelve calcularJornadas (server.js) -> Buffer del .docx */
function informeJornadas(d) {
  const ROJO = 'B42318';
  const GRIS = '667085';
  const ahora = new Date().toLocaleString('es-AR', { dateStyle: 'long', timeStyle: 'short', hour12: false, timeZone: 'America/Argentina/Buenos_Aires' });
  const ps = [
    { estilo: 'titulo', runs: [{ t: `Jornadas — ${d.titulo || d.nombrePropuesta}`, negrita: true, tam: 32 }] },
    { estilo: 'subtitulo', runs: [{ t: `Propuesta "${d.nombrePropuesta}" tal como estaba en CIMBRAPP el ${ahora}. La jornada va desde que cada persona llega al CET con su ingreso hasta que sale con su egreso.`, color: GRIS }] },
  ];
  const cat = (p) => (p.categoria ? ` (${p.categoria.replace('|', ' ')})` : '');
  const grupo = (titulo, lista, { grave = false, render = (p) => [{ t: p.nombre, negrita: true }, { t: `${cat(p)}: ${textoPersona(p)}.` }] } = {}) => {
    if (!lista.length) return;
    ps.push({ estilo: 'grupo', runs: [{ t: `${titulo} (${lista.length})`, negrita: true, tam: 26, color: grave ? ROJO : null }] });
    for (const p of lista) ps.push({ estilo: 'item', runs: [{ t: '•\t' }, ...render(p)] });
  };
  const de = (...estados) => d.personas.filter((p) => estados.includes(p.estado));
  grupo('Jornadas fuera de las reglas', de('CORTA', 'LARGA'), { grave: true });
  grupo('Con un solo sentido o sin recorrido', de('SIN_INGRESO', 'SIN_EGRESO', 'SIN_RECORRIDO'), { grave: true });
  grupo('En la propuesta pero no cuentan en este recorrido', de('NO_CUENTA'), { grave: true });
  grupo('Todas las jornadas', d.personas.filter((p) => p.jornada != null));
  grupo('No entran al armado (no se les arma recorrido)', d.noCuentan || [], { render: (x) => [{ t: x.nombre, negrita: true }, { t: `: ${motivo(x.motivo)}.` }] });
  return docx(ps);
}

module.exports = { informeJornadas, docx, zip };
