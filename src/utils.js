const fs = require('fs');
const path = require('path');

const ZONA_HORARIA_CHILE = 'America/Santiago';

const DOMINIOS_TERCEROS_BLOQUEADOS = [
  'hubspot.com',
  'hs-scripts.com',
  'hsappstatic.net',
  'hs-analytics.net',
  'hs-banner.com',
  'hsadspixel.net',
  'hsforms.com',
  'usemessages.com',
  'intercom.io',
  'intercomcdn.com',
  'hotjar.com',
  'clarity.ms',
  'google-analytics.com',
  'googletagmanager.com'
];

/**
 * Extrae partes de fecha/hora en zona horaria de Chile (America/Santiago).
 * @param {Date} fecha
 * @returns {{ day: string, month: string, year: string, hour: string, minute: string, second: string }}
 */
function obtenerPartesFechaChile(fecha = new Date()) {
  const partes = new Intl.DateTimeFormat('es-CL', {
    timeZone: ZONA_HORARIA_CHILE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(fecha);

  const get = (tipo) => partes.find((p) => p.type === tipo)?.value || '00';
  // En algunos entornos hour12:false puede retornar '24' a medianoche
  const rawHour = get('hour');
  const hour = rawHour === '24' ? '00' : rawHour;

  return {
    day: get('day'),
    month: get('month'),
    year: get('year'),
    hour,
    minute: get('minute'),
    second: get('second')
  };
}

/**
 * Formatea una fecha a dd-mm-yyyy en zona horaria de Chile.
 * @param {Date} fecha
 * @returns {string}
 */
function formatearFechaChile(fecha = new Date()) {
  const { day, month, year } = obtenerPartesFechaChile(fecha);
  return `${day}-${month}-${year}`;
}

/**
 * Genera timestamp seguro para nombres de archivo en zona horaria de Chile (dd-mm-yyyy HH_MM_SS).
 * @param {Date} fecha
 * @returns {string}
 */
function formatearTimestampArchivoChile(fecha = new Date()) {
  const { day, month, year, hour, minute, second } = obtenerPartesFechaChile(fecha);
  return `${day}-${month}-${year} ${hour}_${minute}_${second}`;
}

/**
 * Resta N meses a una fecha calendario en zona horaria de Chile sin desbordar días
 * (ej. 31 de marzo menos 1 mes -> 28/29 de febrero).
 * @param {Date} fecha
 * @param {number} meses
 * @returns {string} Fecha formateada como dd-mm-yyyy
 */
function restarMesesSeguro(fecha = new Date(), meses = 1) {
  const { day, month, year } = obtenerPartesFechaChile(fecha);
  const anioActual = parseInt(year, 10);
  const mesActualIdx = parseInt(month, 10) - 1; // 0-indexed
  const diaActual = parseInt(day, 10);

  const totalMeses = anioActual * 12 + mesActualIdx - meses;
  const anioDestino = Math.floor(totalMeses / 12);
  const mesDestinoIdx = ((totalMeses % 12) + 12) % 12;

  const ultimoDiaMesDestino = new Date(Date.UTC(anioDestino, mesDestinoIdx + 1, 0)).getUTCDate();
  const diaDestino = Math.min(diaActual, ultimoDiaMesDestino);

  const dd = String(diaDestino).padStart(2, '0');
  const mm = String(mesDestinoIdx + 1).padStart(2, '0');
  return `${dd}-${mm}-${anioDestino}`;
}

/**
 * Determina si una URL pertenece a un widget de chat/analytics de terceros
 * que debe bloquearse para evitar overlays sobre botones y esperas colgadas.
 * @param {string} urlString
 * @returns {boolean}
 */
function esUrlBloqueadaTerceros(urlString) {
  try {
    const { hostname } = new URL(urlString);
    const host = hostname.toLowerCase();
    return DOMINIOS_TERCEROS_BLOQUEADOS.some(
      (dominio) => host === dominio || host.endsWith(`.${dominio}`)
    );
  } catch (_) {
    return false;
  }
}

/**
 * Valida que el archivo descargado exista, supere el tamaño mínimo y tenga
 * firma binaria ZIP/XLSX válida ('PK\x03\x04'), evitando páginas de error HTML.
 * @param {string} rutaArchivo
 * @param {number} minBytes
 * @returns {{ size: number }}
 */
function validarArchivoExcel(rutaArchivo, minBytes = 10000) {
  if (!fs.existsSync(rutaArchivo)) {
    throw new Error(`El archivo descargado no existe en disco: ${rutaArchivo}`);
  }

  const stats = fs.statSync(rutaArchivo);
  if (stats.size < minBytes) {
    throw new Error(
      `El archivo descargado está corrupto o incompleto (${(stats.size / 1024).toFixed(2)} KB). Tamaño mínimo esperado: ${(minBytes / 1024).toFixed(2)} KB.`
    );
  }

  const fd = fs.openSync(rutaArchivo, 'r');
  try {
    const header = Buffer.alloc(16);
    const bytesLeidos = fs.readSync(fd, header, 0, 16, 0);
    const esZipValido =
      bytesLeidos >= 4 &&
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      header[2] === 0x03 &&
      header[3] === 0x04;

    if (!esZipValido) {
      const inicioTexto = header.toString('utf8', 0, bytesLeidos).replace(/\s+/g, ' ').trim();
      throw new Error(
        `El archivo descargado no tiene formato XLSX/ZIP válido (inicio detectado: "${inicioTexto}"). Posible respuesta HTML o error del servidor.`
      );
    }
  } finally {
    fs.closeSync(fd);
  }

  return { size: stats.size };
}

/**
 * Emite anotaciones y resumen visible en GitHub Actions cuando se ejecuta en CI.
 * @param {'warning'|'notice'|'error'} nivel
 * @param {string} mensaje
 */
function emitirNotificacionWorkflow(nivel, mensaje) {
  if (process.env.GITHUB_ACTIONS !== 'true') {
    return;
  }

  const limpio = String(mensaje).replace(/\r?\n/g, ' ');
  console.log(`::${nivel}::${limpio}`);

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    try {
      const icono = nivel === 'error' ? '❌' : nivel === 'warning' ? '⚠️' : 'ℹ️';
      fs.appendFileSync(summaryPath, `- ${icono} ${limpio}\n`, 'utf8');
    } catch (_) {}
  }
}

/**
 * Pausa asíncrona en milisegundos.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  ZONA_HORARIA_CHILE,
  DOMINIOS_TERCEROS_BLOQUEADOS,
  obtenerPartesFechaChile,
  formatearFechaChile,
  formatearTimestampArchivoChile,
  restarMesesSeguro,
  esUrlBloqueadaTerceros,
  validarArchivoExcel,
  emitirNotificacionWorkflow,
  esperar
};
