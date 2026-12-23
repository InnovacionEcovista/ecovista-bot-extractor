const { esperar } = require('./utils');

const CSS_OCULTAR_OVERLAYS = `
  #hubspot-messages-iframe-container,
  #hubspot-conversations-iframe,
  iframe[id*="hubspot" i],
  iframe[title="Chat Widget" i],
  .hs-widget-container {
    display: none !important;
    visibility: hidden !important;
    pointer-events: none !important;
    width: 0 !important;
    height: 0 !important;
  }
`;

/**
 * Espera acotada a que la red se estabilice sin abortar si scripts externos
 * mantienen conexiones abiertas.
 */
async function esperarRedEstable(target, timeoutMs = 8000) {
  if (target && typeof target.waitForLoadState === 'function') {
    await target.waitForLoadState('networkidle', { timeout: timeoutMs }).catch(() => {});
  }
}

/**
 * Busca un frame (o página principal) que contenga alguno de los selectores indicados.
 */
async function detectarFrame(page, selectores, maxIntentos = 15, intervaloMs = 1000) {
  for (let intento = 0; intento < maxIntentos; intento++) {
    for (const frame of page.frames()) {
      try {
        for (const selector of selectores) {
          if ((await frame.locator(selector).count()) > 0) {
            return frame;
          }
        }
      } catch (_) {}
    }
    if (intento < maxIntentos - 1) {
      await esperar(intervaloMs);
    }
  }
  return null;
}

/**
 * Oculta widgets flotantes (ej. HubSpot Chat Widget) y tooltips activos tanto
 * en la página principal como dentro del frame activo.
 */
async function limpiarOverlays(scope, page) {
  const limpiarEnContexto = () => {
    const selectores = [
      '#hubspot-messages-iframe-container',
      '#hubspot-conversations-iframe',
      'iframe[id*="hubspot" i]',
      'iframe[title="Chat Widget" i]',
      '.tooltip.in',
      '.tooltip.show'
    ];
    for (const sel of selectores) {
      document.querySelectorAll(sel).forEach((el) => {
        el.style.setProperty('display', 'none', 'important');
        el.style.setProperty('visibility', 'hidden', 'important');
        el.style.setProperty('pointer-events', 'none', 'important');
      });
    }
  };

  if (page && typeof page.evaluate === 'function') {
    await page.evaluate(limpiarEnContexto).catch(() => {});
  }
  if (scope && scope !== page && typeof scope.evaluate === 'function') {
    await scope.evaluate(limpiarEnContexto).catch(() => {});
  }
}

/**
 * Ejecuta clic resiliente sobre botones/enlaces de formulario:
 * 1) Limpia overlays conocidos e intenta clic nativo con timeout acotado.
 * 2) Si un overlay inesperado intercepta eventos de puntero, limpia nuevamente y
 *    dispara el clic vía DOM (el.click()) o force click para no bloquear el ETL.
 */
async function clicResiliente(locator, scope, page, opciones = {}) {
  const descripcion = opciones.descripcion || 'elemento';
  const clickTimeout = opciones.clickTimeout ?? 12000;
  const pausaFallbackMs = opciones.pausaFallbackMs ?? 250;
  const logger = opciones.logger || console.log;

  await locator.waitFor({ state: 'visible', timeout: Math.max(clickTimeout, 15000) });
  if (typeof locator.scrollIntoViewIfNeeded === 'function') {
    await locator.scrollIntoViewIfNeeded().catch(() => {});
  }
  await limpiarOverlays(scope, page);

  try {
    await locator.click({ timeout: clickTimeout });
  } catch (err) {
    const resumen = String(err.message || err).split('\n')[0];
    logger(`⚠️ Clic normal en ${descripcion} bloqueado o lento (${resumen}). Aplicando limpieza de overlays y fallback DOM...`);
    await limpiarOverlays(scope, page);
    if (pausaFallbackMs > 0) {
      await esperar(pausaFallbackMs);
    }

    const ejecutadoDom = await locator
      .evaluate((el) => {
        if (el && typeof el.click === 'function') {
          el.click();
          return true;
        }
        return false;
      })
      .catch(() => false);

    if (!ejecutadoDom) {
      await locator.click({ force: true, timeout: 5000 });
    }
  }
}

module.exports = {
  CSS_OCULTAR_OVERLAYS,
  esperarRedEstable,
  detectarFrame,
  limpiarOverlays,
  clicResiliente
};
