/**
 * ============================================================
 * Servicio de Integración: Bot Extractor -> Webhook Apps Script
 * ============================================================
 *
 * Envía el archivo Excel descargado directamente a la Web App de Apps Script,
 * la cual lo deposita en Google Drive usando la cuota corporativa de Ecovista.
 */

try {
  require('dotenv').config();
} catch (err) {
  if (err.code !== 'MODULE_NOT_FOUND') throw err;
}
const fs = require('fs');
const path = require('path');
const { esperar } = require('./utils');

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_REINTENTOS = 3;

/**
 * Determina si un error HTTP o de red amerita reintento automático.
 * No reintenta errores 4xx (excepto 408/429) como token inválido o payload mal formado.
 * @param {number|null} status
 * @returns {boolean}
 */
function esEstadoReintentable(status) {
  if (status === null || status === undefined) return true; // Error de red / timeout
  return status === 408 || status === 429 || status >= 500;
}

/**
 * Sube un archivo local a Google Drive a través del Webhook de Apps Script,
 * con timeout explícito, validación de respuesta JSON y reintentos ante fallos transitorios.
 *
 * @param {string} rutaArchivoLocal - Ruta absoluta del archivo a subir
 * @param {{ timeoutMs?: number, maxIntentos?: number, esperaBaseMs?: number }} [opciones]
 * @returns {Promise<{success: boolean, fileId: string, fileName: string, fileSize: number}>}
 */
async function subirArchivoADrive(rutaArchivoLocal, opciones = {}) {
  const webAppUrl = process.env.GAS_WEBAPP_URL;
  const secretToken = process.env.WEBHOOK_SECRET_TOKEN;
  const timeoutMs = opciones.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxIntentos = opciones.maxIntentos ?? DEFAULT_MAX_REINTENTOS;
  const esperaBaseMs = opciones.esperaBaseMs ?? 2000;

  if (!webAppUrl) {
    throw new Error('GAS_WEBAPP_URL no configurada en el archivo .env');
  }

  if (!secretToken) {
    throw new Error('WEBHOOK_SECRET_TOKEN no configurado en el archivo .env');
  }

  if (!fs.existsSync(rutaArchivoLocal)) {
    throw new Error(`El archivo a subir no existe en disco: ${rutaArchivoLocal}`);
  }

  const nombreArchivo = path.basename(rutaArchivoLocal);
  console.log(`[Google Drive Webhook] Preparando envío de "${nombreArchivo}"...`);

  const buffer = fs.readFileSync(rutaArchivoLocal);
  const contenidoBase64 = buffer.toString('base64');
  const tamanoKb = (buffer.length / 1024).toFixed(2);

  console.log(`[Google Drive Webhook] Tamaño: ${tamanoKb} KB. Transfiriendo a Google Apps Script...`);

  const payloadJson = JSON.stringify({
    token: secretToken,
    nombreArchivo,
    contenidoBase64
  });

  let ultimoError;

  for (let intento = 1; intento <= maxIntentos; intento++) {
    let statusHttp = null;
    try {
      const response = await fetch(webAppUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: payloadJson,
        redirect: 'follow', // Imprescindible: Apps Script redirige (302) a script.googleusercontent.com
        signal: AbortSignal.timeout(timeoutMs)
      });

      statusHttp = response.status;
      const cuerpoTexto = await response.text();

      if (!response.ok) {
        const preview = cuerpoTexto.slice(0, 300).replace(/\s+/g, ' ').trim();
        throw new Error(`Error HTTP ${response.status}: ${preview}`);
      }

      let resultado;
      try {
        resultado = JSON.parse(cuerpoTexto);
      } catch (_) {
        const preview = cuerpoTexto.slice(0, 200).replace(/\s+/g, ' ').trim();
        throw new Error(`Respuesta inesperada no-JSON desde Apps Script (HTTP ${response.status}): ${preview}`);
      }

      if (resultado.error) {
        // Rechazo lógico desde doPost (ej. token inválido -> no reintentar si sugiere autorización)
        if (/no autorizado|token/i.test(resultado.error)) {
          statusHttp = 401;
        }
        throw new Error(`Rechazado por Apps Script: ${resultado.error}`);
      }

      console.log(`[Google Drive Webhook] ¡Archivo recibido y guardado en Drive con éxito!`);
      console.log(`   ID en Google Drive: ${resultado.fileId}`);
      console.log(`   Nombre: ${resultado.fileName}`);

      return resultado;
    } catch (err) {
      ultimoError = err;
      const puedeReintentar = intento < maxIntentos && esEstadoReintentable(statusHttp);

      if (!puedeReintentar) {
        throw err;
      }

      const esperaMs = esperaBaseMs * intento;
      console.warn(
        `[Google Drive Webhook] ⚠️ Intento ${intento}/${maxIntentos} falló (${err.message}). Reintentando en ${esperaMs / 1000}s...`
      );
      await esperar(esperaMs);
    }
  }

  throw ultimoError;
}

module.exports = { subirArchivoADrive };
