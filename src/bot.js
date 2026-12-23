/**
 * ============================================================
 * Bot Extractor Desatendido: iConstruye -> Excel Local -> Drive
 * ============================================================
 *
 * Flujo de ejecución:
 *  1. Inicia sesión en https://cl.iconstruye.com/loginsso.aspx
 *  2. Navega al menú Facturación -> Control de Documentos
 *  3. Selecciona "Todos los Centros de Gestión"
 *  4. Ejecuta la búsqueda
 *  5. Descarga y valida el reporte Excel (ReporteControlFacturas_*.xlsx)
 *  6. Sube el archivo principal a Google Drive vía Webhook
 *  7. (No bloqueante) Extrae Documentos Recibidos desde iHub / ARM
 *     (iHub_Documentos_*.xlsx) con reintento local y fallback de rango
 */

require('dotenv').config();
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { subirArchivoADrive } = require('./driveService');
const {
  formatearTimestampArchivoChile,
  restarMesesSeguro,
  esUrlBloqueadaTerceros,
  validarArchivoExcel,
  emitirNotificacionWorkflow,
  esperar
} = require('./utils');
const {
  CSS_OCULTAR_OVERLAYS,
  esperarRedEstable,
  detectarFrame,
  clicResiliente
} = require('./browserHelpers');

// Configuración leída de variables de entorno (.env)
const CONFIG = {
  user: process.env.ICONSTRUYE_USER,
  org: process.env.ICONSTRUYE_ORG || 'CONSTRUCTORAINNTEC',
  pass: process.env.ICONSTRUYE_PASS,
  headless: process.env.HEADLESS === 'true', // true = sin UI (servidor/CI), false = navegador visible
  debug: process.argv.includes('--debug') || process.env.DEBUG === 'true',
  downloadDir: process.env.DOWNLOAD_DIR || path.resolve(__dirname, '..', 'downloads'),
  timeout: 60000,
  clickTimeout: 12000,
  networkIdleTimeout: 8000
};

function log(mensaje) {
  const ahora = new Date().toLocaleTimeString('es-CL', {
    hour12: false,
    timeZone: 'America/Santiago'
  });
  console.log(`[${ahora}] [Bot iConstruye] ${mensaje}`);
}

function clicBot(locator, scope, page, descripcion) {
  return clicResiliente(locator, scope, page, {
    descripcion,
    clickTimeout: CONFIG.clickTimeout,
    logger: log
  });
}

/**
 * Ejecuta un intento completo de descarga y carga a Drive en el módulo iHub / ARM.
 */
async function ejecutarIntentoIhub(page, { usarRangoUnMes = true, estado = {} } = {}) {
  const tabFE = page.locator('text=Facturación Electrónica').first();
  if (!(await tabFE.isVisible().catch(() => false))) {
    log('Barra principal no visible; regresando a escritorio iConstruye...');
    await page.goto('https://cl.iconstruye.com/includes/default.aspx', { waitUntil: 'domcontentloaded' });
    await esperarRedEstable(page);
  }

  await tabFE.waitFor({ state: 'visible', timeout: 20000 });
  await tabFE.hover();
  await esperar(500);

  const menuRecibidos = page.locator('text=Consultar Documentos Recibidos').first();
  await menuRecibidos.waitFor({ state: 'visible', timeout: 15000 });
  await menuRecibidos.click();

  await esperarRedEstable(page);
  await esperar(2500);

  const scope = await detectarFrame(page, ['text=Limpiar filtros', '#range-desde'], 20);
  if (!scope) {
    throw new Error('No se pudo detectar el formulario de Consultar Documentos Recibidos (iHub).');
  }
  log(`Formulario iHub detectado en frame: ${scope.name() || scope.url()}`);

  const hoy = new Date();
  let fechaModificada = false;

  if (usarRangoUnMes) {
    const fechaDesdeStr = restarMesesSeguro(hoy, 1);
    try {
      const inputDesde = scope.locator('#range-desde').first();
      if (await inputDesde.isVisible().catch(() => false)) {
        await inputDesde.evaluate((el, val) => {
          el.removeAttribute('readonly');
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
        }, fechaDesdeStr);
        await esperar(400);

        const valorFinal = (await inputDesde.inputValue()).trim();
        if (valorFinal === fechaDesdeStr) {
          fechaModificada = true;
          log(`Fecha emisión Desde actualizada a 1 mes atrás: ${fechaDesdeStr}`);
        } else {
          log(`⚠️ #range-desde quedó con valor "${valorFinal}" en vez de "${fechaDesdeStr}". Se usará rango actual.`);
        }
      }
    } catch (errFecha) {
      log(`⚠️ No se pudo ajustar fecha en iHub (${errFecha.message}). Continuando con rango por defecto (10 días).`);
    }
  } else {
    log('Usando rango por defecto de iHub (10 días) como fallback de resiliencia.');
  }

  log(`Ejecutando búsqueda en iHub (${fechaModificada ? 'rango 1 mes' : 'rango por defecto 10 días'})...`);

  const btnBuscarIhub = scope.locator('#buscar, button:has-text("Buscar"), a:has-text("Buscar")').first();
  await Promise.all([
    page
      .waitForResponse(
        (res) => res.status() === 200 && /ichub|recep|document|buscar/i.test(res.url()),
        { timeout: 45000 }
      )
      .catch(() => null),
    clicBot(btnBuscarIhub, scope, page, 'botón Buscar de iHub').then(() => {
      estado.consultaEnviada = true;
    })
  ]);

  await esperarRedEstable(page);
  await esperar(2000);

  const btnExcelIhub = scope.locator('#btnDescargarExcel, a[title*="Descargar resultados" i]').first();
  await btnExcelIhub.waitFor({ state: 'visible', timeout: 20000 });

  log('Haciendo clic en #btnDescargarExcel y esperando descarga de iHub...');
  const [downloadIhub] = await Promise.all([
    page.waitForEvent('download', { timeout: 90000 }),
    clicBot(btnExcelIhub, scope, page, 'botón Descargar Excel de iHub')
  ]);

  const nombreConFecha = `iHub_Documentos_${formatearTimestampArchivoChile(hoy)}.xlsx`;
  const rutaDestinoIhub = path.join(CONFIG.downloadDir, nombreConFecha);
  await downloadIhub.saveAs(rutaDestinoIhub);

  const statsIhub = validarArchivoExcel(rutaDestinoIhub, 10000);
  log(`Descarga iHub completada: "${nombreConFecha}" (${(statsIhub.size / 1024).toFixed(2)} KB).`);

  const driveIhub = await subirArchivoADrive(rutaDestinoIhub);
  log(`Archivo iHub disponible en Google Drive: ${driveIhub.fileName} (ID: ${driveIhub.fileId})`);
  return rutaDestinoIhub;
}

/**
 * Paso 7 (Camino 2 - Híbrido): Extrae Documentos Recibidos de iHub en la misma
 * sesión SSO con hasta 2 intentos locales antes de activar modo respaldo.
 */
async function descargarYSubirDocumentosIhub(page) {
  log('----------------------------------------------------');
  log('Paso 7 (iHub / ARM): Iniciando extracción de Documentos Recibidos...');

  const maxIntentos = 2;
  let usarRangoUnMes = true;

  for (let intento = 1; intento <= maxIntentos; intento++) {
    const estado = { consultaEnviada: false };
    try {
      if (intento > 1) {
        log(`Reintento local iHub (${intento}/${maxIntentos})...`);
      }
      return await ejecutarIntentoIhub(page, { usarRangoUnMes, estado });
    } catch (err) {
      if (intento >= maxIntentos) {
        throw err;
      }
      log(`⚠️ Intento ${intento} de iHub falló (${err.message}). Recargando escritorio para reintentar...`);
      // Si la consulta de 1 mes ya se envió pero falló al esperar resultados o descargar, usar rango por defecto (10 días)
      if (estado.consultaEnviada) {
        usarRangoUnMes = false;
      }
      await page.goto('https://cl.iconstruye.com/includes/default.aspx', { waitUntil: 'domcontentloaded' }).catch(() => {});
      await esperarRedEstable(page);
      await esperar(1500);
    }
  }
}

async function ejecutarExtraccion() {
  log('====================================================');
  log('Iniciando proceso de extracción desatendida');
  log(`Modo Headless: ${CONFIG.headless ? 'Activado (desatendido sin UI)' : 'Desactivado (navegador visible)'}`);
  log('====================================================');

  if (!CONFIG.user || !CONFIG.pass) {
    throw new Error('Variables ICONSTRUYE_USER o ICONSTRUYE_PASS no configuradas en el archivo .env');
  }

  if (!fs.existsSync(CONFIG.downloadDir)) {
    fs.mkdirSync(CONFIG.downloadDir, { recursive: true });
  }

  const browser = await chromium.launch({
    headless: CONFIG.headless,
    args: ['--start-maximized', '--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: CONFIG.headless ? { width: 1920, height: 1080 } : null
  });

  // Bloquear widgets flotantes y trackers externos (HubSpot, analytics) para evitar overlays y esperas colgadas
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (esUrlBloqueadaTerceros(url)) {
      if (CONFIG.debug) {
        log(`[DEBUG] Recurso externo bloqueado: ${url}`);
      }
      return route.abort();
    }
    return route.continue();
  });

  // Defensa en profundidad: ocultar contenedores de chat/overlays en la página y todos los iframes
  await context.addInitScript((css) => {
    const inyectar = () => {
      if (document.getElementById('bot-ocultar-overlays-css')) return;
      const style = document.createElement('style');
      style.id = 'bot-ocultar-overlays-css';
      style.textContent = css;
      (document.head || document.documentElement).appendChild(style);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', inyectar, { once: true });
    } else {
      inyectar();
    }
  }, CSS_OCULTAR_OVERLAYS);

  await context.tracing.start({ screenshots: true, snapshots: true }).catch(() => {});

  const page = await context.newPage();
  page.setDefaultTimeout(CONFIG.timeout);

  page.on('dialog', async (dialog) => {
    log(`⚠️ Diálogo de iConstruye (${dialog.type()}): "${dialog.message()}"`);
    await dialog.accept().catch(() => {});
  });

  let rutaTracePendiente = null;

  try {
    // ------------------------------------------------------------
    // 1. LOGIN SSO
    // ------------------------------------------------------------
    log('Paso 1/5: Navegando a la página de inicio de sesión...');
    await page.goto('https://cl.iconstruye.com/loginsso.aspx', { waitUntil: 'domcontentloaded' });

    const tabUsuario = page.locator('text=Ingresa con tu usuario');
    if (await tabUsuario.isVisible().catch(() => false)) {
      await tabUsuario.click();
    }

    log('Completando credenciales...');
    await page.locator('input[placeholder*="usuario" i]').first().fill(CONFIG.user);
    await page
      .locator('input[placeholder*="organización" i], input[placeholder*="organizacion" i]')
      .first()
      .fill(CONFIG.org);
    await page.locator('input[type="password"]').first().fill(CONFIG.pass);

    log('Enviando formulario de login...');
    const botonLogin = page.locator('button:has-text("Inicia sesión"), input[value*="Inicia sesión" i]').first();
    await clicBot(botonLogin, page, page, 'botón Inicia sesión');

    log('Esperando carga del escritorio principal...');
    await page.waitForURL(/.*(includes|default|escritorio).*/i, { timeout: 30000 });
    log('Autenticación exitosa en iConstruye.');

    // ------------------------------------------------------------
    // 2. NAVEGACIÓN A "CONTROL DE DOCUMENTOS"
    // ------------------------------------------------------------
    log('Paso 2/5: Abriendo módulo Facturación -> Control de Documentos...');
    const tabFacturacion = page.getByText('Facturación', { exact: true }).first();
    await tabFacturacion.waitFor({ state: 'visible' });
    await tabFacturacion.hover();

    const menuControlDocs = page.locator('text=Control de Documentos').first();
    await menuControlDocs.waitFor({ state: 'visible' });
    await menuControlDocs.click();

    await esperarRedEstable(page);
    log('Módulo Control de Documentos cargado.');

    // ------------------------------------------------------------
    // DETECCIÓN DE FRAME / IFRAME
    // ------------------------------------------------------------
    log('Identificando contenedor del formulario (página principal o iframe)...');
    let scope = await detectarFrame(page, ['text=Control de Facturas'], 15);
    if (scope) {
      log(`Formulario detectado dentro del frame: ${scope.name() || scope.url()}`);
    } else {
      scope = page;
      log('Buscando selectores con frameLocator("iframe")...');
      const hayIframe = await page.locator('iframe').count();
      if (hayIframe > 0) {
        log(`Se detectaron ${hayIframe} iframes en la página.`);
        scope = page.frameLocator('iframe').first();
      }
    }

    // ------------------------------------------------------------
    // 3. SELECCIÓN DE "TODOS LOS CENTROS DE GESTIÓN"
    // ------------------------------------------------------------
    log('Paso 3/5: Configurando filtro Centro de Gestión a "Todos los Centros"...');
    const selectCentro = scope.locator('select').first();
    await selectCentro.waitFor({ state: 'visible' });

    const opciones = await selectCentro.locator('option').allInnerTexts();
    log(`Opciones detectadas en Centro de Gestión: ${opciones.length}`);
    log(`Listado de opciones: ${JSON.stringify(opciones)}`);

    const opcionTodos = opciones.find((opt) => /todos/i.test(opt.trim()));
    if (!opcionTodos) {
      // P0.5 Hardening: Nunca adivinar un centro individual si desapareció "Todos"
      throw new Error(
        `No se encontró la opción "Todos los Centros de Gestión" en el combobox de iConstruye. Opciones disponibles: ${JSON.stringify(opciones)}`
      );
    }

    log(`Seleccionando opción: "${opcionTodos.trim()}"`);
    await selectCentro.selectOption({ label: opcionTodos.trim() });

    await esperar(1500);
    await esperarRedEstable(page);

    // ------------------------------------------------------------
    // 4. EJECUTAR BÚSQUEDA
    // ------------------------------------------------------------
    log('Paso 4/5: Presionando botón "Buscar"...');
    const botonBuscar = scope.locator('input[value="Buscar"], button:has-text("Buscar")').first();

    await Promise.all([
      page
        .waitForResponse(
          (res) => res.url().toLowerCase().includes('iconstruye') && res.request().method() === 'POST',
          { timeout: 60000 }
        )
        .catch(() => null),
      clicBot(botonBuscar, scope, page, 'botón Buscar de Control de Documentos')
    ]);

    log('Esperando renderizado completo de resultados en el frame...');
    await esperarRedEstable(scope);
    await esperarRedEstable(page);
    await esperar(1500);

    // ------------------------------------------------------------
    // 5. DESCARGAR REPORTE EXCEL
    // ------------------------------------------------------------
    log('Paso 5/5: Localizando botón "Excel" y capturando descarga...');
    if (typeof scope.evaluate === 'function') {
      await scope.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await esperar(1000);
    }

    const selectorExcel =
      'input[value*="Excel" i], button:has-text("Excel"), a:has-text("Excel"), [id*="btnExcel" i], [name*="btnExcel" i]';

    let coincidencias = await scope.locator(selectorExcel).count();
    log(`Elementos coincidentes con selector Excel en el frame: ${coincidencias}`);

    if (coincidencias === 0) {
      log('Buscando botón Excel en todos los frames...');
      for (const f of page.frames()) {
        const c = await f.locator(selectorExcel).count();
        if (c > 0) {
          log(`¡Botón Excel encontrado en el frame: ${f.name() || f.url()}! (${c} elemento/s)`);
          scope = f;
          coincidencias = c;
          break;
        }
      }
    }

    const candidatos = scope.locator(selectorExcel);
    let botonExcel = candidatos.first();
    for (let i = 0; i < coincidencias; i++) {
      const candidato = candidatos.nth(i);
      if (await candidato.isVisible().catch(() => false)) {
        botonExcel = candidato;
        log(`Botón Excel visible seleccionado (índice ${i} de ${coincidencias}).`);
        break;
      }
    }

    log('Haciendo clic en Excel y esperando descarga...');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 90000 }),
      clicBot(botonExcel, scope, page, 'botón Excel de Control de Documentos')
    ]);

    const nombreOriginal = download.suggestedFilename();
    const rutaDestino = path.join(CONFIG.downloadDir, nombreOriginal);

    log(`Descargando archivo: "${nombreOriginal}"...`);
    await download.saveAs(rutaDestino);

    const stats = validarArchivoExcel(rutaDestino, 10000);
    log('Descarga completada exitosamente.');
    log(`   Ubicación: ${rutaDestino}`);
    log(`   Tamaño: ${(stats.size / 1024).toFixed(2)} KB`);

    // ------------------------------------------------------------
    // 6. SUBIR ARCHIVO A GOOGLE DRIVE (FASE 2 - WEBHOOK)
    // ------------------------------------------------------------
    log('Paso 6: Subiendo archivo a Google Drive vía Webhook...');
    try {
      const driveResult = await subirArchivoADrive(rutaDestino);
      log(`Archivo disponible en Google Drive: ${driveResult.fileName} (ID: ${driveResult.fileId})`);
    } catch (errDrive) {
      log(`❌ ERROR CRÍTICO DRIVE: No se pudo subir el archivo al Webhook (${errDrive.message}).`);
      throw new Error(`Fallo en la transferencia a Google Drive: ${errDrive.message}`);
    }

    // ------------------------------------------------------------
    // 7. EXTRACCIÓN COMPLEMENTARIA iHUB / ARM (CAMINO 2 - HÍBRIDO)
    // ------------------------------------------------------------
    if (process.env.SKIP_IHUB_DOWNLOAD !== 'true') {
      try {
        await descargarYSubirDocumentosIhub(page);
      } catch (errIhub) {
        const msgAviso = `No se pudo descargar/subir Documentos.xlsx desde iHub (${errIhub.message}). El ETL operará en modo respaldo.`;
        log(`⚠️ AVISO iHub (no bloqueante): ${msgAviso}`);
        emitirNotificacionWorkflow('warning', msgAviso);

        const marca = Date.now();
        const rutaScreenshotIhub = path.join(CONFIG.downloadDir, `error_ihub_${marca}.png`);
        await page.screenshot({ path: rutaScreenshotIhub, fullPage: true }).catch(() => {});
        log(`Captura de depuración iHub guardada en: ${rutaScreenshotIhub}`);
        rutaTracePendiente = path.join(CONFIG.downloadDir, `trace_ihub_${marca}.zip`);
      }
    } else {
      log('Paso 7 (iHub) omitido por variable SKIP_IHUB_DOWNLOAD=true.');
    }

    return rutaDestino;
  } catch (error) {
    log(`❌ ERROR durante la ejecución: ${error.message}`);
    emitirNotificacionWorkflow('error', `Fallo del bot extractor: ${error.message}`);

    const marca = Date.now();
    const rutaScreenshot = path.join(CONFIG.downloadDir, `error_${marca}.png`);
    await page.screenshot({ path: rutaScreenshot, fullPage: true }).catch(() => {});
    log(`Captura del error guardada en: ${rutaScreenshot}`);
    rutaTracePendiente = path.join(CONFIG.downloadDir, `trace_error_${marca}.zip`);
    throw error;
  } finally {
    await context.tracing
      .stop(rutaTracePendiente ? { path: rutaTracePendiente } : undefined)
      .catch(() => {});
    if (rutaTracePendiente && fs.existsSync(rutaTracePendiente)) {
      log(`Traza de depuración Playwright guardada en: ${rutaTracePendiente}`);
    }
    log('Cerrando navegador...');
    await browser.close();
  }
}

/**
 * P1.1 Orquestador con Micro-Reintentos y Backoff
 * Si iConstruye o la red fallan momentáneamente, reintenta hasta 3 veces.
 */
async function ejecutarConReintentos(maxIntentos = 3, esperaSegundos = 120) {
  for (let intento = 1; intento <= maxIntentos; intento++) {
    try {
      if (intento > 1) {
        log('====================================================');
        log(`Iniciando REINTENTO ${intento} de ${maxIntentos}...`);
        log('====================================================');
      }
      const ruta = await ejecutarExtraccion();
      return ruta;
    } catch (error) {
      log(`⚠️ Intento ${intento} falló: ${error.message}`);
      if (intento < maxIntentos) {
        log(`Pausa de resiliencia: esperando ${esperaSegundos} segundos antes del reintento...`);
        await esperar(esperaSegundos * 1000);
      } else {
        log(`❌ Se agotaron los ${maxIntentos} intentos programados.`);
        throw error;
      }
    }
  }
}

// Ejecución directa desde CLI
if (require.main === module) {
  ejecutarConReintentos()
    .then((ruta) => {
      console.log(`\nExtracción finalizada con éxito: ${ruta}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('\nFalló el bot extractor tras reintentos:', err.message);
      process.exit(1);
    });
}

module.exports = {
  ejecutarExtraccion,
  ejecutarConReintentos
};
