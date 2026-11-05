# Ecovista Bot Extractor (iConstruye -> Google Drive)

Bot automatizado desatendido con Playwright para la extracción diaria de facturas desde la plataforma iConstruye y su carga directa en Google Drive mediante Webhook de Google Apps Script.

## Arquitectura

1. **Extractor (Playwright Node.js):**
   - Inicia sesión mediante SSO en iConstruye.
   - Navega al módulo `Facturación -> Control de Documentos`.
   - Selecciona "Todos los Centros de Gestión".
   - Ejecuta la búsqueda y descarga el reporte en formato Excel (`.xlsx`).
2. **Cargador (Drive Webhook Service):**
   - Codifica el binario en Base64.
   - Envía el archivo vía HTTP POST a la Web App de Google Apps Script.
   - Apps Script almacena el archivo en la carpeta corporativa de Google Drive.
3. **Automatización (GitHub Actions):**
   - Ejecuta de forma programada todas las noches a las 22:00 hrs (hora de Chile).

## Variables de Entorno Requeridas (GitHub Secrets)

- `ICONSTRUYE_USER`: Usuario de acceso a iConstruye.
- `ICONSTRUYE_ORG`: Organización de iConstruye (ej: `INNTEC`).
- `ICONSTRUYE_PASS`: Contraseña de iConstruye.
- `GAS_WEBAPP_URL`: URL del endpoint Webhook de Google Apps Script (`/exec`).
- `WEBHOOK_SECRET_TOKEN`: Token de seguridad compartido con Apps Script.

