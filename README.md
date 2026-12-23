# Ecovista Bot Extractor (iConstruye -> Google Drive)

Bot automatizado desatendido con Playwright para la extracción diaria de facturas desde la plataforma iConstruye y su carga directa en Google Drive mediante Webhook de Google Apps Script.

## Arquitectura

1. **Extractor (`src/bot.js` + `src/utils.js`, Playwright Node.js):**
   - Inicia sesión mediante SSO en iConstruye bloqueando widgets/trackers de terceros (ej. HubSpot) y fijando viewport `1920x1080` en modo headless.
   - Navega al módulo `Facturación -> Control de Documentos`.
   - Selecciona obligatoriamente `"Todos los Centros de Gestión"` y ejecuta la búsqueda.
   - Descarga `ReporteControlFacturas_*.xlsx`, valida tamaño mínimo y cabecera binaria XLSX (`PK`), y lo sube a Drive.
   - **Paso 7 complementario (no bloqueante, iHub / ARM):** navega a `Facturación Electrónica -> Consultar Documentos Recibidos`, ajusta `#range-desde` a 1 mes atrás, descarga `Documentos.xlsx` como `iHub_Documentos_*.xlsx`, valida integridad y lo sube a Drive (con reintento local y fallback al rango por defecto de 10 días).
2. **Cargador (`src/driveService.js`):**
   - Codifica el binario en Base64 y lo envía vía HTTP POST al Webhook de Google Apps Script con timeout explícito (`AbortSignal.timeout`), validación JSON y reintentos locales ante fallos de red/5xx.
3. **Automatización (`.github/workflows/extractor_nocturno.yml`):**
   - Orquestado vía `workflow_dispatch` desde Google Apps Script (`GitHubTriggerService.gs`).
   - Ejecuta `npm test`, corre el bot y conserva capturas/trazas Playwright (`downloads/error*.png`, `downloads/trace*.zip`) incluso ante fallos no bloqueantes de iHub.

## Variables de Entorno Requeridas (GitHub Secrets)

- `ICONSTRUYE_USER`: Usuario de acceso a iConstruye.
- `ICONSTRUYE_ORG`: Organización de iConstruye (ej: `CONSTRUCTORAINNTEC`).
- `ICONSTRUYE_PASS`: Contraseña de iConstruye.
- `GAS_WEBAPP_URL`: URL del endpoint Webhook de Google Apps Script (`/exec`).
- `WEBHOOK_SECRET_TOKEN`: Token de seguridad compartido con Apps Script.
- `SKIP_IHUB_DOWNLOAD` *(opcional)*: Si es `'true'`, omite el Paso 7 (iHub / ARM).

## Pruebas

```bash
npm test
```
