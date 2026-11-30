/**
 * ============================================================
 * Bot Extractor Desatendido: iConstruye -> Excel Local
 * ============================================================
 * 
 * Flujo de ejecución:
 *  1. Inicia sesión en https://cl.iconstruye.com/loginsso.aspx
 *  2. Navega al menú Facturación -> Control de Documentos
 *  3. Selecciona "Todos los Centros de Gestión"
 *  4. Ejecuta la búsqueda
 *  5. Descarga el reporte Excel a la carpeta downloads/
 */

require('dotenv').config();
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { subirArchivoADrive } = require('./driveService');

// Configuración leída de variables de entorno (.env)
const CONFIG = {
  user: process.env.ICONSTRUYE_USER,
  org: process.env.ICONSTRUYE_ORG || 'CONSTRUCTORAINNTEC',
  pass: process.env.ICONSTRUYE_PASS,
  headless: process.env.HEADLESS === 'true', // false permite ver la ventana en pantalla
  // Carpeta interna del bot (o configurada en .env)
  downloadDir: process.env.DOWNLOAD_DIR || path.resolve(__dirname, '..', 'downloads'),
  idCarpetaExcel: process.env.ID_CARPETA_EXCEL || '17r6dXBAsKpxFn4PVkJa-Rthm-ky797AN',
  timeout: 60000 // 60 segundos de timeout para operaciones de red / consultas pesadas
};

function log(mensaje) {
  const ahora = new Date().toLocaleTimeString('es-CL', {
    hour12: false,
    timeZone: 'America/Santiago'
  });
  console.log(`[${ahora}] [Bot iConstruye] ${mensaje}`);
}

/**
 * Formatea una fecha a dd-mm-yyyy en zona horaria de Chile (para filtro iHub).
 */
function formatearFechaChile_(fecha) {
  const partes = new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).formatToParts(fecha);
  const d = partes.find(p => p.type === 'day').value;
  const m = partes.find(p => p.type === 'month').value;
  const y = partes.find(p => p.type === 'year').value;
  return `${d}-${m}-${y}`;
}

/**
 * Genera timestamp seguro para nombres de archivo en zona horaria de Chile (dd-mm-yyyy_HH_MM_SS).
 */
function formatearTimestampArchivoChile_(fecha) {
  const partes = new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(fecha);
  const get = t => partes.find(p => p.type === t).value;
  return `${get('day')}-${get('month')}-${get('year')} ${get('hour')}_${get('minute')}_${get('second')}`;
}

/**
 * Paso 7 (Camino 2 - Híbrido): Dentro de la misma sesión SSO, navega a
 * "Facturación Electrónica -> Consultar Documentos Recibidos" (iHub),
 * amplía el rango de Fecha Emisión a 1 mes (con fallback automático a 10 días),
 * descarga Documentos.xlsx, lo renombra a iHub_Documentos_*.xlsx y lo sube a Drive.
 *
 * Es tolerante a fallos: si iHub falla, registra advertencia y screenshot sin abortar
 * el reporte principal de Control de Documentos que ya fue subido a Drive.
 */
async function descargarYSubirDocumentosIhub(page) {
  log('----------------------------------------------------');
  log('Paso 7 (iHub / ARM): Iniciando extracción de Documentos Recibidos...');

  // Asegurar que la barra de navegación principal esté visible
  const tabFE = page.locator('text=Facturación Electrónica').first();
  if (!(await tabFE.isVisible().catch(() => false))) {
    log('Barra principal no visible; regresando a escritorio iConstruye...');
    await page.goto('https://cl.iconstruye.com/includes/default.aspx', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
  }

  await tabFE.waitFor({ state: 'visible', timeout: 20000 });
  await tabFE.hover();
  await page.waitForTimeout(500);

  const menuRecibidos = page.locator('text=Consultar Documentos Recibidos').first();
  await menuRecibidos.waitFor({ state: 'visible', timeout: 15000 });
  await menuRecibidos.click();

  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(2500);

  // Detectar iframe de iHub (usualmente frame[name="detalle"] con apps.iconstruye.com/ichub/recepcion.aspx)
  let scope = page;
  let encontrado = false;
  for (let intento = 0; intento < 20; intento++) {
    for (const frame of page.frames()) {
      try {
        const tieneLimpiar = await frame.locator('text=Limpiar filtros').count();
        const tieneFecha = await frame.locator('#range-desde').count();
        if (tieneLimpiar > 0 || tieneFecha > 0) {
          log(`Formulario iHub detectado en frame: ${frame.name() || frame.url()}`);
          scope = frame;
          encontrado = true;
          break;
        }
      } catch (_) {}
    }
    if (encontrado) break;
    await page.waitForTimeout(1000);
  }

  if (!encontrado) {
    throw new Error('No se pudo detectar el formulario de Consultar Documentos Recibidos (iHub).');
  }

  // Cambiar Fecha emisión Desde a 1 mes atrás (fallback automático a 10 días por defecto si falla)
  const hoy = new Date();
  const haceUnMes = new Date(hoy);
  haceUnMes.setMonth(haceUnMes.getMonth() - 1);
  const fechaDesdeStr = formatearFechaChile_(haceUnMes);

  let fechaModificada = false;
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
      await page.waitForTimeout(400);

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

  // Presionar botón Buscar (#buscar)
  log(`Ejecutando búsqueda en iHub (${fechaModificada ? 'rango 1 mes' : 'rango por defecto 10 días'})...`);
  const btnBuscarIhub = scope.locator('#buscar, button:has-text("Buscar"), a:has-text("Buscar")').first();
  await btnBuscarIhub.waitFor({ state: 'visible', timeout: 15000 });
  await Promise.all([
    page.waitForResponse(
      res => res.status() === 200 && /ichub|recep|document|buscar/i.test(res.url()),
      { timeout: 45000 }
    ).catch(() => null),
    btnBuscarIhub.click()
  ]);
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(2500);

  // Clic en botón de descarga Excel (#btnDescargarExcel, ícono lista junto a Limpiar filtros)
  const btnExcelIhub = scope.locator('#btnDescargarExcel, a[title*="Descargar resultados" i]').first();
  await btnExcelIhub.waitFor({ state: 'visible', timeout: 20000 });

  log('Haciendo clic en #btnDescargarExcel y esperando descarga de iHub...');
  const [downloadIhub] = await Promise.all([
    page.waitForEvent('download', { timeout: 90000 }),
    btnExcelIhub.click()
  ]);

  const nombreConFecha = `iHub_Documentos_${formatearTimestampArchivoChile_(hoy)}.xlsx`;
  const rutaDestinoIhub = path.join(CONFIG.downloadDir, nombreConFecha);
  await downloadIhub.saveAs(rutaDestinoIhub);

  const statsIhub = fs.statSync(rutaDestinoIhub);
  if (statsIhub.size < 10000) {
    throw new Error(`El archivo iHub descargado parece incompleto (${(statsIhub.size / 1024).toFixed(2)} KB).`);
  }

  log(`Descarga iHub completada: "${nombreConFecha}" (${(statsIhub.size / 1024).toFixed(2)} KB).`);

  // Subir a la misma carpeta de Drive vía el mismo Webhook
  const driveIhub = await subirArchivoADrive(rutaDestinoIhub);
  log(`Archivo iHub disponible en Google Drive: ${driveIhub.fileName} (ID: ${driveIhub.fileId})`);
  return rutaDestinoIhub;
}

async function ejecutarExtraccion() {
  log('====================================================');
  log('Iniciando proceso de extracción desatendida');
  log(`Modo Headless: ${CONFIG.headless ? 'Activado (desatendido sin UI)' : 'Desactivado (navegador visible)'}`);
  log('====================================================');

  if (!CONFIG.user || !CONFIG.pass) {
    throw new Error('Variables ICONSTRUYE_USER o ICONSTRUYE_PASS no configuradas en el archivo .env');
  }

  // Asegurar que la carpeta de descargas exista
  if (!fs.existsSync(CONFIG.downloadDir)) {
    fs.mkdirSync(CONFIG.downloadDir, { recursive: true });
  }

  const browser = await chromium.launch({
    headless: CONFIG.headless,
    args: ['--start-maximized', '--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = await browser.newContext({
    acceptDownloads: true,
    viewport: null // Usa el tamaño maximizado de la pantalla
  });

  const page = await context.newPage();
  page.setDefaultTimeout(CONFIG.timeout);

  // Registrar y aceptar cualquier alerta JavaScript que dispare iConstruye
  page.on('dialog', async (dialog) => {
    log(`⚠️ Diálogo de iConstruye (${dialog.type()}): "${dialog.message()}"`);
    await dialog.accept().catch(() => {});
  });

  try {
    // ------------------------------------------------------------
    // 1. LOGIN SSO
    // ------------------------------------------------------------
    log('Paso 1/5: Navegando a la página de inicio de sesión...');
    await page.goto('https://cl.iconstruye.com/loginsso.aspx', { waitUntil: 'domcontentloaded' });

    // Asegurar que la pestaña "Ingresa con tu usuario" esté seleccionada
    const tabUsuario = page.locator('text=Ingresa con tu usuario');
    if (await tabUsuario.isVisible()) {
      await tabUsuario.click();
    }

    log('Completando credenciales...');
    // Campo Usuario
    const inputUser = page.locator('input[placeholder*="usuario" i]').first();
    await inputUser.fill(CONFIG.user);

    // Campo Organización
    const inputOrg = page.locator('input[placeholder*="organización" i], input[placeholder*="organizacion" i]').first();
    await inputOrg.fill(CONFIG.org);

    // Campo Contraseña
    const inputPass = page.locator('input[type="password"]').first();
    await inputPass.fill(CONFIG.pass);

    // Clic en botón "Inicia sesión"
    log('Enviando formulario de login...');
    const botonLogin = page.locator('button:has-text("Inicia sesión"), input[value*="Inicia sesión" i]').first();
    await botonLogin.click();

    // Esperar navegación post-login al escritorio
    log('Esperando carga del escritorio principal...');
    await page.waitForURL(/.*(includes|default|escritorio).*/i, { timeout: 30000 });
    log('Autenticación exitosa en iConstruye.');

    // ------------------------------------------------------------
    // 2. NAVEGACIÓN A "CONTROL DE DOCUMENTOS"
    // ------------------------------------------------------------
    log('Paso 2/5: Abriendo módulo Facturación -> Control de Documentos...');
    
    // Hover en pestaña "Facturación"
    const tabFacturacion = page.locator('text=Facturación').first();
    await tabFacturacion.waitFor({ state: 'visible' });
    await tabFacturacion.hover();

    // Clic en submenú "Control de Documentos"
    const menuControlDocs = page.locator('text=Control de Documentos').first();
    await menuControlDocs.waitFor({ state: 'visible' });
    await menuControlDocs.click();

    // Esperar que cargue la vista de control de facturas
    await page.waitForLoadState('networkidle');
    log('Módulo Control de Documentos cargado.');

    // ------------------------------------------------------------
    // DETECCIÓN DE FRAME / IFRAME (iConstruye usa iframes para el contenido)
    // ------------------------------------------------------------
    log('Identificando contenedor del formulario (página principal o iframe)...');
    let scope = page;
    let encontrado = false;

    // Esperar hasta 15 segundos a que aparezca "Control de Facturas" en la página o en algún frame
    for (let intento = 0; intento < 15; intento++) {
      for (const frame of page.frames()) {
        try {
          const tieneTitulo = await frame.locator('text=Control de Facturas').count();
          if (tieneTitulo > 0) {
            log(` Formulario detectado dentro del frame: ${frame.name() || frame.url()}`);
            scope = frame;
            encontrado = true;
            break;
          }
        } catch (_) {}
      }
      if (encontrado) break;
      await page.waitForTimeout(1000);
    }

    if (!encontrado) {
      log('Buscando selectores con frameLocator("iframe")...');
      // Si no fue detectado en page.frames(), probamos frameLocator genérico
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

    // Localizar el combobox/select de Centro de Gestión dentro del scope (frame)
    const selectCentro = scope.locator('select').first();
    await selectCentro.waitFor({ state: 'visible' });

    // Obtener todas las opciones disponibles para buscar la que indica "Todos"
    const opciones = await selectCentro.locator('option').allInnerTexts();
    log(`Opciones detectadas en Centro de Gestión: ${opciones.length}`);
    log(`Listado de opciones: ${JSON.stringify(opciones)}`);

    // Buscar la opción que contenga "TODOS" (case-insensitive)
    let opcionTodos = opciones.find(opt => /todos/i.test(opt.trim()));
    if (opcionTodos) {
      log(`Seleccionando opción: "${opcionTodos.trim()}"`);
      await selectCentro.selectOption({ label: opcionTodos.trim() });
    } else {
      // P0.5 Hardening: Nunca adivinar un centro individual si desapareció "Todos"
      throw new Error(`No se encontró la opción "Todos los Centros de Gestión" en el combobox de iConstruye. Opciones disponibles: ${JSON.stringify(opciones)}`);
    }

    // En ASP.NET algunos dropdowns disparan PostBack automático al cambiar
    await page.waitForTimeout(1500);
    await page.waitForLoadState('networkidle');

    // ------------------------------------------------------------
    // 4. EJECUTAR BÚSQUEDA
    // ------------------------------------------------------------
    log('Paso 4/5: Presionando botón "Buscar"...');
    const botonBuscar = scope.locator('input[value="Buscar"], button:has-text("Buscar")').first();

    // Esperar explícitamente la respuesta POST del servidor al presionar Buscar
    await Promise.all([
      page.waitForResponse(
        res => res.url().toLowerCase().includes('iconstruye') && res.request().method() === 'POST',
        { timeout: 60000 }
      ).catch(() => null),
      botonBuscar.click()
    ]);

    log('Esperando renderizado completo de resultados en el frame...');
    if (typeof scope.waitForLoadState === 'function') {
      await scope.waitForLoadState('networkidle').catch(() => {});
    }
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(1500);

    // ------------------------------------------------------------
    // 5. DESCARGAR REPORTE EXCEL
    // ------------------------------------------------------------
    log('Paso 5/5: Localizando botón "Excel" y capturando descarga...');

    // Hacer scroll hacia el final del frame para asegurar que se rendericen todos los elementos del pie
    if (typeof scope.evaluate === 'function') {
      await scope.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(1000);
    }

    // Buscar el botón Excel con múltiples variantes de selector
    const selectorExcel = 'input[value*="Excel" i], button:has-text("Excel"), a:has-text("Excel"), [id*="btnExcel" i], [name*="btnExcel" i]';
    
    // Contar cuántos coinciden en el frame
    let coincidencias = await scope.locator(selectorExcel).count();
    log(`Elementos coincidentes con selector Excel en el frame: ${coincidencias}`);

    if (coincidencias === 0) {
      // Si no está en el frame 'detalle', buscar en todos los frames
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

    // Seleccionar explícitamente el botón visible (evita hacer clic en botones de pestañas ocultas)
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

    await botonExcel.waitFor({ state: 'visible', timeout: 30000 });
    await botonExcel.scrollIntoViewIfNeeded();

    // Escuchar el evento de descarga nativa del navegador
    log('Haciendo clic en Excel y esperando descarga...');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 90000 }), // Hasta 90s para generar el Excel
      botonExcel.click()
    ]);

    const nombreOriginal = download.suggestedFilename();
    const rutaDestino = path.join(CONFIG.downloadDir, nombreOriginal);

    log(`Descargando archivo: "${nombreOriginal}"...`);
    await download.saveAs(rutaDestino);

    const stats = fs.statSync(rutaDestino);
    // P1.3 Validación de integridad: un archivo menor a 10 KB indica descarga truncada o página de error HTML
    if (stats.size < 10000) {
      throw new Error(`El archivo descargado está corrupto o incompleto (${(stats.size / 1024).toFixed(2)} KB). Tamaño mínimo esperado: 10 KB.`);
    }

    log(` Descarga completada exitosamente.`);
    log(`   Ubicación: ${rutaDestino}`);
    log(`   Tamaño: ${(stats.size / 1024).toFixed(2)} KB`);

    // ------------------------------------------------------------
    // 6. SUBIR ARCHIVO A GOOGLE DRIVE (FASE 2 - WEBHOOK)
    // ------------------------------------------------------------
    log('Paso 6: Subiendo archivo a Google Drive vía Webhook...');
    try {
      const driveResult = await subirArchivoADrive(rutaDestino);
      log(` Archivo disponible en Google Drive: ${driveResult.fileName} (ID: ${driveResult.fileId})`);
    } catch (errDrive) {
      // P0.1 Hardening: Si no se subió a Drive, el bot DEBE fallar explícitamente para no reportar falso éxito
      log(`❌ ERROR CRÍTICO DRIVE: No se pudo subir el archivo al Webhook (${errDrive.message}).`);
      throw new Error(`Fallo en la transferencia a Google Drive: ${errDrive.message}`);
    }

    // ------------------------------------------------------------
    // 7. EXTRACCIÓN COMPLEMENTARIA iHUB / ARM (CAMINO 2 - HÍBRIDO)
    //    Tolerante a fallos: si iHub falla, Control de Documentos ya
    //    quedó cargado en Drive y el ETL matutino opera en modo respaldo.
    // ------------------------------------------------------------
    if (process.env.SKIP_IHUB_DOWNLOAD !== 'true') {
      try {
        await descargarYSubirDocumentosIhub(page);
      } catch (errIhub) {
        log(`⚠️ AVISO iHub (no bloqueante): No se pudo descargar/subir Documentos.xlsx (${errIhub.message}).`);
        const rutaScreenshotIhub = path.join(CONFIG.downloadDir, `error_ihub_${Date.now()}.png`);
        await page.screenshot({ path: rutaScreenshotIhub, fullPage: true }).catch(() => {});
        log(`Captura de depuración iHub guardada en: ${rutaScreenshotIhub}`);
      }
    } else {
      log('Paso 7 (iHub) omitido por variable SKIP_IHUB_DOWNLOAD=true.');
    }

    return rutaDestino;

  } catch (error) {
    log(`❌ ERROR durante la ejecución: ${error.message}`);
    // Tomar captura de pantalla de depuración en caso de error
    const rutaScreenshot = path.join(CONFIG.downloadDir, `error_${Date.now()}.png`);
    await page.screenshot({ path: rutaScreenshot, fullPage: true }).catch(() => {});
    log(`Captura del error guardada en: ${rutaScreenshot}`);
    throw error;
  } finally {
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
        log(`====================================================`);
        log(`Iniciando REINTENTO ${intento} de ${maxIntentos}...`);
        log(`====================================================`);
      }
      const ruta = await ejecutarExtraccion();
      return ruta;
    } catch (error) {
      log(`⚠️ Intento ${intento} falló: ${error.message}`);
      if (intento < maxIntentos) {
        log(`Pausa de resiliencia: esperando ${esperaSegundos} segundos antes del reintento...`);
        await new Promise(resolve => setTimeout(resolve, esperaSegundos * 1000));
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
      console.log(`\n Extracción finalizada con éxito: ${ruta}`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('\n Falló el bot extractor tras reintentos:', err.message);
      process.exit(1);
    });
}

module.exports = { ejecutarExtraccion, ejecutarConReintentos };

