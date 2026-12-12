// indicaciones.js
// Indicaciones guardadas: pedidos concretos que el armado respeta SIEMPRE, más allá
// de las reglas generales (horario institucional, jornadas...). Se escriben en el
// front con palabras comunes, Claude las traduce a una de estas formas y, una vez
// confirmadas, quedan en data/escenarios/<id>/indicaciones.json como { id: indicacion }.
//
// Forma de una indicación (todos los campos están siempre; los que no aplican van en null / []):
//   tipo        uno de TIPOS (abajo)
//   sentido     'IN' (ingreso), 'OUT' (egreso) o 'AMBOS'
//   desde/hasta 'HH:MM' o null (sin límite)
//   referencia  qué hora se mira: 'inicio' = hora del recorrido (la que se ve en CIMBRAPP, cuando sale el vehículo)
//               o 'cet' = cuando llega al CET (ingreso) / sale del CET (egreso; para el egreso es lo mismo)
//   minimo      número de personas (solo minimo_personas)
//   personas    ids de CIMBRAPP
//   vehiculo    nombre del vehículo (CONFIG.VEHICULOS) o null
//   descripcion texto corto para mostrar
//   texto       lo que escribió la persona usuaria
//   activa      false = guardada pero no se aplica
//
//   obligatoria true  = DURA: nunca se rompe (si deja a alguien sin opción, queda sin recorrido)
//               false / sin dato = FLEXIBLE: se cumple siempre que se pueda; si la única forma de no
//               dejar a alguien afuera es romperla, se rompe y el armado avisa (VER solver.js)

const { hhmmAMin, minAHhmm } = require('./utils');

const TIPOS = {
  minimo_personas: 'Los recorridos (de ese sentido y, si se indica, en esa franja horaria) llevan al menos `minimo` personas.',
  sin_recorridos: 'No hay recorridos de ese sentido en la franja desde–hasta (si se indica vehiculo, solo ese vehículo no hace recorridos ahí).',
  horario_persona: 'Las personas indicadas viajan, en ese sentido, solo en recorridos dentro de la franja desde–hasta.',
  juntos: 'Las personas indicadas viajan siempre en el mismo recorrido (en ese sentido).',
  separados: 'Las personas indicadas nunca comparten recorrido (en ese sentido).',
  vehiculo_persona: 'Las personas indicadas viajan solo en ese vehículo (en ese sentido).',
};

const SENTIDOS = ['IN', 'OUT', 'AMBOS'];
const esHora = (v) => typeof v === 'string' && /^\d{1,2}:\d{2}$/.test(v);

/** Lista de errores de una indicación (vacía si está bien). idsValidos: Set de ids de personas (opcional) */
function validarIndicacion(ind, { idsValidos = null, vehiculos = [] } = {}) {
  const err = [];
  if (!ind || typeof ind !== 'object') return ['Indicación vacía'];
  if (!Object.prototype.hasOwnProperty.call(TIPOS, ind.tipo)) err.push(`Tipo "${ind.tipo}" desconocido`);
  if (!SENTIDOS.includes(ind.sentido)) err.push('Sentido inválido');
  for (const k of ['desde', 'hasta']) if (ind[k] != null && !esHora(ind[k])) err.push(`"${k}" inválido`);
  if (ind.desde && ind.hasta && hhmmAMin(ind.desde) > hhmmAMin(ind.hasta)) err.push('"desde" es después de "hasta"');
  if (!['inicio', 'cet'].includes(ind.referencia)) err.push('Referencia inválida');
  if (!Array.isArray(ind.personas)) err.push('Personas inválidas');
  const personas = ind.personas || [];
  if (idsValidos) for (const id of personas) if (!idsValidos.has(String(id))) err.push(`Persona "${id}" no existe`);
  if (ind.vehiculo != null && vehiculos.length && !vehiculos.includes(ind.vehiculo)) err.push(`Vehículo "${ind.vehiculo}" no existe`);
  switch (ind.tipo) {
    case 'minimo_personas':
      if (!Number.isInteger(ind.minimo) || ind.minimo < 2) err.push('El mínimo de personas tiene que ser 2 o más');
      break;
    case 'sin_recorridos':
      if (!ind.desde && !ind.hasta && !ind.vehiculo) err.push('Falta la franja horaria (o el vehículo)');
      break;
    case 'horario_persona':
      if (!personas.length) err.push('Faltan las personas');
      if (!ind.desde && !ind.hasta) err.push('Falta la franja horaria');
      break;
    case 'juntos':
    case 'separados':
      if (personas.length < 2) err.push('Hacen falta al menos 2 personas');
      break;
    case 'vehiculo_persona':
      if (!personas.length) err.push('Faltan las personas');
      if (!ind.vehiculo) err.push('Falta el vehículo');
      break;
    default:
  }
  return err;
}

/** Texto legible, para la consola y como respaldo del front */
function describir(ind, nombrePorId = {}) {
  const sent = { IN: 'ingresos', OUT: 'egresos', AMBOS: 'ingresos y egresos' }[ind.sentido];
  const ref = ind.referencia === 'cet' ? (ind.sentido === 'IN' ? 'llegando al CET' : 'saliendo del CET') : 'con hora de recorrido';
  const franja = ind.desde && ind.hasta ? `${ref} entre ${ind.desde} y ${ind.hasta}`
    : ind.desde ? `${ref} desde las ${ind.desde}` : ind.hasta ? `${ref} hasta las ${ind.hasta}` : '';
  const quienes = (ind.personas || []).map((id) => nombrePorId[id] || id).join(', ');
  switch (ind.tipo) {
    case 'minimo_personas': return `Recorridos de ${sent} con al menos ${ind.minimo} personas${franja ? ` (${franja})` : ''}`;
    case 'sin_recorridos': return `Sin ${sent}${ind.vehiculo ? ` en ${ind.vehiculo}` : ''} ${franja}`.trim();
    case 'horario_persona': return `${quienes}: ${sent} ${franja}`;
    case 'juntos': return `${quienes}: siempre juntos (${sent})`;
    case 'separados': return `${quienes}: nunca en el mismo recorrido (${sent})`;
    case 'vehiculo_persona': return `${quienes}: solo en ${ind.vehiculo} (${sent})`;
    default: return ind.descripcion || ind.tipo;
  }
}

/**
 * Arma el chequeo que usa el solver. Devuelve null si no hay indicaciones activas, o
 * evaluar({ dir, personaIds, inicio, horaCet, vehiculo }) -> { prohibido, incumple } para cada
 * opción (recorrido + hora + vehículo):
 *   prohibido  true si rompe alguna indicación OBLIGATORIA (esa opción no se usa nunca)
 *   incumple   textos de las indicaciones FLEXIBLES que rompe (se usa solo si no queda otra
 *              para no dejar a alguien afuera, y se avisa)
 */
function crearFiltro(indicacionesObj) {
  const lista = Object.values(indicacionesObj || {}).filter((i) => i && i.activa !== false && validarIndicacion(i).length === 0);
  if (!lista.length) return null;
  const preparadas = lista.map((i) => ({
    ...i,
    texto: i.legible || describir(i),
    personas: new Set((i.personas || []).map(String)),
    lo: i.desde ? hhmmAMin(i.desde) : -Infinity,
    hi: i.hasta ? hhmmAMin(i.hasta) : Infinity,
  }));
  const rompe = (i, { dir, personaIds, inicio, horaCet, vehiculo }) => {
    if (i.sentido !== 'AMBOS' && i.sentido !== dir) return false;
    const hora = i.referencia === 'cet' ? horaCet : inicio;
    const enFranja = hora >= i.lo - 1e-9 && hora <= i.hi + 1e-9;
    const cuantas = personaIds.filter((id) => i.personas.has(id)).length;
    switch (i.tipo) {
      case 'minimo_personas': return enFranja && personaIds.length < i.minimo;
      case 'sin_recorridos': return enFranja && (!i.vehiculo || i.vehiculo === vehiculo);
      case 'horario_persona': return cuantas > 0 && !enFranja;
      case 'juntos': return cuantas > 0 && cuantas < i.personas.size;
      case 'separados': return cuantas > 1;
      case 'vehiculo_persona': return cuantas > 0 && vehiculo !== i.vehiculo;
      default: return false;
    }
  };
  return function evaluar(op) {
    let prohibido = false;
    const incumple = [];
    for (const i of preparadas) {
      if (!rompe(i, op)) continue;
      if (i.obligatoria === true) prohibido = true;
      else incumple.push(i.texto);
    }
    return { prohibido, incumple };
  };
}

// =======================================================================
// Interpretación con Claude
// =======================================================================

const MODELO = 'claude-opus-5-5';

const ESQUEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['entendi', 'pregunta', 'indicaciones'],
  properties: {
    entendi: { type: 'string', description: 'Qué entendiste, en castellano rioplatense (voseo), corto. Si el pedido tiene consecuencias (ej. personas que cambian de recorrido o pueden quedar sin lugar), decilo.' },
    pregunta: { type: ['string', 'null'], description: 'Si el pedido es ambiguo o no se puede expresar con las indicaciones disponibles, la pregunta o la explicación; si no, null.' },
    indicaciones: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['tipo', 'sentido', 'desde', 'hasta', 'referencia', 'minimo', 'personas', 'vehiculo', 'descripcion'],
        properties: {
          tipo: { type: 'string', enum: Object.keys(TIPOS) },
          sentido: { type: 'string', enum: SENTIDOS },
          desde: { type: ['string', 'null'], description: 'HH:MM o null' },
          hasta: { type: ['string', 'null'], description: 'HH:MM o null' },
          referencia: { type: 'string', enum: ['inicio', 'cet'] },
          minimo: { type: ['integer', 'null'] },
          personas: { type: 'array', items: { type: 'string' }, description: 'ids exactos de la lista de personas' },
          vehiculo: { type: ['string', 'null'] },
          descripcion: { type: 'string', description: 'La indicación en una frase corta, en castellano' },
        },
      },
    },
  },
};

function instrucciones() {
  return `Sos parte de un programa que arma los recorridos de transporte de un centro de día (el CET) para personas con discapacidad. Las personas usuarias de la institución viajan en vehículos propios: el ingreso las busca en su casa y las lleva al CET; el egreso las lleva del CET a su casa. El programa arma todo de nuevo cada vez con un optimizador, respetando reglas generales (horario institucional, duración de la jornada, preferencias horarias de cada persona, capacidad de los vehículos).

Quien coordina el transporte escribe pedidos con sus palabras. Tu trabajo es traducir cada pedido a "indicaciones": restricciones concretas que el optimizador respeta siempre en los próximos armados. No modificás recorridos a mano: como el armado se rehace desde cero, un pedido como "sacá ese recorrido" se traduce en la regla que hace que ese recorrido no vuelva a aparecer (por ejemplo, un mínimo de personas en esa franja, o que no haya ingresos en ese horario), eligiendo la versión más acotada que cumpla lo pedido sin afectar otros recorridos de más.

Tipos de indicación disponibles:
${Object.entries(TIPOS).map(([k, v]) => `- ${k}: ${v}`).join('\n')}

Campos:
- sentido: IN = ingreso, OUT = egreso, AMBOS.
- referencia: "inicio" = la hora del recorrido (cuando sale el vehículo; es la hora que se ve en el listado y la que suele mencionar quien coordina al decir "el ingreso de las 11"); "cet" = la hora de llegada al CET (ingreso) o de salida del CET (egreso). Usá "cet" cuando el pedido hable de a qué hora llega o sale alguien del CET.
- desde / hasta: HH:MM, null = sin límite. Para "el recorrido de las 11" usá una franja chica alrededor de esa hora (ej. 10:50 a 11:10) según el listado.
- personas: SOLO ids exactos de la lista. Si un nombre es ambiguo o no está, preguntá.
- vehiculo: uno de los nombres exactos de la flota, o null.
- Las indicaciones se guardan como flexibles: el armado las cumple siempre que pueda, y si la única forma de no dejar a alguien sin recorrido es romper una, la rompe y lo avisa. Quien coordina puede marcar una como obligatoria (no se rompe nunca, aunque alguien quede sin recorrido) con un tilde en la lista; vos no lo decidís. Si el pedido dice que algo no puede pasar "nunca, bajo ningún concepto", mencioná en "entendi" que conviene tildarla como obligatoria y que eso puede dejar a alguien sin lugar.

Las reglas generales (horario institucional, duración de las jornadas, cada cuántos minutos salen los recorridos, empezar y terminar con todos los vehículos) se cambian en el recuadro de reglas del recorrido, arriba en el front: si el pedido es sobre eso, no armes una indicación; decile dónde cambiarlo.

Si el pedido no se puede expresar con estos tipos (por ejemplo, cambiar una dirección, o algo que ya se configura en otra parte del front), devolvé indicaciones vacías y explicalo en "pregunta", sugiriendo cómo hacerlo. Si falta un dato para decidir, preguntá en "pregunta" y no inventes. Escribí en castellano rioplatense con voseo, en tono simple y respetuoso; a las personas que viajan referite como "personas" o "personas usuarias".`;
}

/** Resumen legible del último armado (output/<escenario>/recorridos_revision.json) */
function resumenArmado(revision) {
  if (!revision || !revision.recorridos) return '(todavía no hay un armado guardado)';
  const filas = [];
  for (const [vehiculo, porHora] of Object.entries(revision.recorridos)) {
    for (const [hora, lista] of Object.entries(porHora)) {
      const grupos = { entra: [], sale: [] };
      for (const p of lista) (grupos[p.inOrOut] || (grupos[p.inOrOut] = [])).push(p);
      for (const [io, ps] of Object.entries(grupos)) {
        if (!ps.length) continue;
        const dur = ps[0].duracion;
        const fin = typeof dur === 'number' ? minAHhmm(hhmmAMin(hora) + dur) : '?';
        const tipo = io === 'entra' ? `INGRESO (llega al CET ${fin})` : `EGRESO (sale del CET ${hora}, termina ${fin})`;
        filas.push({ t: hhmmAMin(hora), txt: `${hora} ${vehiculo} ${tipo}, ${ps.length} personas: ${ps.map((p) => p.text).join(', ')}` });
      }
    }
  }
  filas.sort((a, b) => a.t - b.t);
  const sin = ((revision.revisar || {}).advertencias || []).filter((a) => a.tipo === 'SIN_LUGAR').map((a) => `${a.personas.join(', ')}: ${a.detalle}`);
  return filas.map((f) => f.txt).join('\n') + (sin.length ? `\n\nSin recorrido:\n${sin.join('\n')}` : '');
}

/**
 * Le pide a Claude que traduzca `texto` a indicaciones. Devuelve
 * { entendi, pregunta, indicaciones: [...con errores y descripcion legible] }.
 */
/** Le pide a Claude una respuesta con la forma de `esquema` (JSON Schema) y la devuelve ya parseada */
async function pedirJson({ system, contenido, esquema }) {
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic();
  const resp = await client.beta.messages.create({
    model: MODELO,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: esquema } },
    system,
    messages: [{ role: 'user', content: contenido }],
  });
  if (resp.stop_reason === 'refusal') throw new Error('Claude no pudo procesar este pedido. Probá escribirlo de otra forma.');
  if (resp.stop_reason === 'max_tokens') throw new Error('La respuesta de Claude quedó cortada. Probá con un pedido más corto.');
  const bloque = resp.content.find((b) => b.type === 'text');
  if (!bloque) throw new Error('Claude no devolvió respuesta');
  return JSON.parse(bloque.text);
}

async function interpretar({ texto, escenario, reglas, personas, vehiculos, revision, indicacionesActuales }) {
  const nombrePorId = Object.fromEntries(personas.map((p) => [String(p.id), p.nombre]));
  const contexto = `Recorrido (escenario): ${escenario.titulo}
Horario institucional: ${reglas.apertura} a ${reglas.cierre}. Jornada simple ${reglas.jornadas.SIMPLE.horas} h, completa ${reglas.jornadas.COMPLETA.horas} h, apoyo ${reglas.jornadas.APOYO.horas} h${reglas.turnosSimples ? ' (la simple en turno mañana o tarde)' : ' (turno único)'}. Los recorridos salen cada ${reglas.salidasCadaMin} min.
Regla "Empezar y terminar con todos los vehículos" (el primer ingreso del día sale con todos los vehículos a la misma hora, y el último egreso también): ${reglas.todosEnPuntas ? 'activada' : 'desactivada'}. Se prende o apaga en las reglas del recorrido, no con una indicación.
Flota: ${vehiculos.join(', ')}

Personas (id | nombre | jornada):
${personas.map((p) => `${p.id} | ${p.nombre} | ${p.jornada || '-'}`).join('\n')}

Indicaciones ya guardadas:
${Object.values(indicacionesActuales || {}).map((i) => `- ${describir(i, nombrePorId)}${i.activa === false ? ' (apagada)' : ''}`).join('\n') || '(ninguna)'}

Último armado:
${resumenArmado(revision)}`;

  const out = await pedirJson({ system: instrucciones(), contenido: `${contexto}\n\nPedido de quien coordina:\n${texto}`, esquema: ESQUEMA });
  const idsValidos = new Set(personas.map((p) => String(p.id)));
  out.indicaciones = (out.indicaciones || []).map((i) => {
    const ind = { ...i, texto, activa: true };
    return { ...ind, errores: validarIndicacion(ind, { idsValidos, vehiculos }), legible: describir(ind, nombrePorId) };
  });
  return out;
}

module.exports = { TIPOS, validarIndicacion, describir, crearFiltro, interpretar, resumenArmado, pedirJson };
