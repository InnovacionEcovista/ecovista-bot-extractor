/**
 * ============================================================
 * Servicio de Integración: Bot Extractor -> Webhook Apps Script
 * ============================================================
 * 
 * Envía el archivo Excel descargado directamente a la Web App de Apps Script,
 * la cual lo deposita en Google Drive usando la cuota corporativa de Ecovista.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');

/**
 * Sube un archivo local a Google Drive a través del Webhook de Apps Script
 * 
 * @param {string} rutaArchivoLocal - Ruta absoluta del archivo a subir
 * @returns {Promise<{success: boolean, fileId: string, fileName: string, fileSize: number}>}
 */
async function subirArchivoADrive(rutaArchivoLocal) {
  const webAppUrl = process.env.GAS_WEBAPP_URL;
  const secretToken = process.env.WEBHOOK_SECRET_TOKEN;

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

  // Leer archivo binario y codificar en Base64
  const buffer = fs.readFileSync(rutaArchivoLocal);
  const contenidoBase64 = buffer.toString('base64');
  const tamanoKb = (buffer.length / 1024).toFixed(2);

  console.log(`[Google Drive Webhook] Tamaño: ${tamanoKb} KB. Transfiriendo a Google Apps Script...`);

  const payload = {
    token: secretToken,
    nombreArchivo: nombreArchivo,
    contenidoBase64: contenidoBase64
  };

  const response = await fetch(webAppUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    redirect: 'follow' // Imprescindible: Apps Script redirige (302) a script.googleusercontent.com
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Error HTTP ${response.status}: ${errorText}`);
  }

  const resultado = await response.json();

  if (resultado.error) {
    throw new Error(`Rechazado por Apps Script: ${resultado.error}`);
  }

  console.log(`[Google Drive Webhook]  ¡Archivo recibido y guardado en Drive con éxito!`);
  console.log(`   ID en Google Drive: ${resultado.fileId}`);
  console.log(`   Nombre: ${resultado.fileName}`);

  return resultado;
}

module.exports = { subirArchivoADrive };
