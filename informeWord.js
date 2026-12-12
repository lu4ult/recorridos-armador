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

/** Un tramo de texto: { t, negrita, color, fondo, tam (en medios puntos) } */
const run = ({ t, negrita = false, color = null, fondo = null, tam = null }) => `<w:r><w:rPr>${negrita ? '<w:b/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}${fondo ? `<w:shd w:val="clear" w:color="auto" w:fill="${fondo}"/>` : ''}${tam ? `<w:sz w:val="${tam}"/><w:szCs w:val="${tam}"/>` : ''}</w:rPr><w:t xml:space="preserve">${xml(t)}</w:t></w:r>`;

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

/**
 * Tabla: { tabla: { columnas: [{ titulo, ancho (twips), centrado }], filas: [[texto, ...]] } }.
 * La fila de títulos se repite en cada hoja.
 */
function tabla({ columnas, filas }) {
  const borde = (lado) => `<w:${lado} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`;
  const celda = (texto, col, { titulo = false, gris = false } = {}) => `<w:tc><w:tcPr><w:tcW w:w="${col.ancho}" w:type="dxa"/>${titulo ? '<w:shd w:val="clear" w:color="auto" w:fill="E8EEF7"/>' : gris ? '<w:shd w:val="clear" w:color="auto" w:fill="F7F7F7"/>' : ''}<w:vAlign w:val="center"/></w:tcPr><w:p><w:pPr><w:spacing w:before="40" w:after="40"/>${col.centrado ? '<w:jc w:val="center"/>' : ''}</w:pPr>${run({ t: texto, negrita: titulo, tam: 20 })}</w:p></w:tc>`;
  const cabecera = `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${columnas.map((c) => celda(c.titulo, c, { titulo: true })).join('')}</w:tr>`;
  const cuerpo = filas.map((f, i) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${f.map((x, j) => celda(x, columnas[j], { gris: i % 2 === 1 })).join('')}</w:tr>`).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="${columnas.reduce((a, c) => a + c.ancho, 0)}" w:type="dxa"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(borde).join('')}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${columnas.map((c) => `<w:gridCol w:w="${c.ancho}"/>`).join('')}</w:tblGrid>${cabecera}${cuerpo}</w:tbl>`;
}

/** bloques: párrafos ({ runs, estilo }) o tablas ({ tabla }) */
function docx(bloques) {
  const documento = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bloques.map((b) => (b.tabla ? tabla(b.tabla) : parrafo(b))).join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`;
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

// semáforo de jornadas (mismos colores que el front)
const FONDO_SEMAFORO = { amarillo: 'FFE566', naranja: 'FFB15C', rojo: 'FF7A7A', celeste: 'A8E1FA', azul: '6FA8FF', violeta: 'C39BFF' };

function textoPersona(p) {
  const det = p.llega != null && p.sale != null ? ` (llega ${hm(p.llega)}${p.cuentaDesde != null ? `, cuenta desde las ${hm(p.cuentaDesde)}` : ''}, sale ${hm(p.sale)})` : '';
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
    { estilo: 'subtitulo', runs: [{ t: `Propuesta "${d.nombrePropuesta}" tal como estaba en CIMBRAPP el ${ahora}. La jornada va desde que cada persona llega al CET con su ingreso (o desde la apertura, si llega antes) hasta que sale con su egreso.`, color: GRIS }] },
  ];
  // Tabla de horarios de cada persona
  const conRecorrido = d.personas.filter((p) => p.llega != null || p.sale != null);
  if (conRecorrido.length) {
    const h = (m) => (m != null ? hm(m) : '—');
    const h5 = (m) => (m != null ? hm(Math.round(m / 5) * 5) : '—'); // horarios en casa: aproximados, a múltiplos de 5 min
    ps.push({ estilo: 'grupo', runs: [{ t: `Horarios (${conRecorrido.length})`, negrita: true, tam: 26 }] });
    ps.push({
      tabla: {
        columnas: [
          { titulo: 'Nombre y apellido', ancho: 3238 },
          { titulo: 'Recogida en casa', ancho: 1600, centrado: true },
          { titulo: 'Llegada al CET', ancho: 1600, centrado: true },
          { titulo: 'Salida del CET', ancho: 1600, centrado: true },
          { titulo: 'Llegada a casa', ancho: 1600, centrado: true },
        ],
        filas: conRecorrido.map((p) => [p.nombre, h5(p.recogeCasa), h(p.llega), h(p.sale), h5(p.llegaCasa)]),
      },
    });
    ps.push({ estilo: 'normal', runs: [{ t: d.avisoHorarios || 'Los horarios en casa son aproximados: CIMBRAPP guarda la hora y la duración de cada recorrido, y la hora de cada parada se calcula con el orden de las paradas y los tiempos de manejo. "—" = no tiene ese recorrido.', color: d.avisoHorarios ? ROJO : GRIS, tam: 18 }] });
  }
  const cat = (p) => (p.categoria ? ` (${p.categoria.replace('|', ' ')})` : '');
  const grupo = (titulo, lista, { grave = false, render = (p) => [{ t: p.nombre, negrita: true, fondo: FONDO_SEMAFORO[p.semaforo] || null }, { t: `${cat(p)}: ${textoPersona(p)}.` }] } = {}) => {
    if (!lista.length) return;
    ps.push({ estilo: 'grupo', runs: [{ t: `${titulo} (${lista.length})`, negrita: true, tam: 26, color: grave ? ROJO : null }] });
    for (const p of lista) ps.push({ estilo: 'item', runs: [{ t: '•\t' }, ...render(p)] });
  };
  const de = (...estados) => d.personas.filter((p) => estados.includes(p.estado));
  const fuera = de('CORTA', 'LARGA').sort((a, b) => (b.desvio || 0) - (a.desvio || 0));
  if (fuera.length) {
    ps.push({ estilo: 'grupo', runs: [{ t: `Jornadas fuera de las reglas (${fuera.length})`, negrita: true, tam: 26, color: ROJO }] });
    ps.push({ estilo: 'normal', runs: [
      { t: 'El color del nombre dice cuánto se sale de lo que permiten las reglas. Más corta: ', color: GRIS, tam: 18 },
      { t: ' hasta 30 min ', fondo: FONDO_SEMAFORO.amarillo, tam: 18 }, { t: ' ', tam: 18 },
      { t: ' de 31 a 60 min ', fondo: FONDO_SEMAFORO.naranja, tam: 18 }, { t: ' ', tam: 18 },
      { t: ' más de 1 h ', fondo: FONDO_SEMAFORO.rojo, tam: 18 },
      { t: '. Más larga: ', color: GRIS, tam: 18 },
      { t: ' hasta 30 min ', fondo: FONDO_SEMAFORO.celeste, tam: 18 }, { t: ' ', tam: 18 },
      { t: ' de 31 a 60 min ', fondo: FONDO_SEMAFORO.azul, tam: 18 }, { t: ' ', tam: 18 },
      { t: ' más de 1 h ', fondo: FONDO_SEMAFORO.violeta, tam: 18 },
      { t: '. Ordenadas de la más grave a la menos grave.', color: GRIS, tam: 18 },
    ] });
    for (const p of fuera) ps.push({ estilo: 'item', runs: [{ t: '•\t' }, { t: p.nombre, negrita: true, fondo: FONDO_SEMAFORO[p.semaforo] || null }, { t: `${cat(p)}: ${textoPersona(p)}.` }] });
  }
  grupo('Con un solo sentido o sin recorrido', de('SIN_INGRESO', 'SIN_EGRESO', 'SIN_RECORRIDO'), { grave: true });
  grupo('En la propuesta pero no cuentan en este recorrido', de('NO_CUENTA'), { grave: true });
  grupo('Todas las jornadas', d.personas.filter((p) => p.jornada != null));
  grupo('No entran al armado (no se les arma recorrido)', d.noCuentan || [], { render: (x) => [{ t: x.nombre, negrita: true }, { t: `: ${motivo(x.motivo)}.` }] });
  return docx(ps);
}

module.exports = { informeJornadas, docx, zip };
