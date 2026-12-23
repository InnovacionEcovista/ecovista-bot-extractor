const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  formatearFechaChile,
  formatearTimestampArchivoChile,
  restarMesesSeguro,
  esUrlBloqueadaTerceros,
  validarArchivoExcel
} = require('../src/utils');
const {
  esperarRedEstable,
  detectarFrame,
  clicResiliente
} = require('../src/browserHelpers');
const { subirArchivoADrive } = require('../src/driveService');

test('restarMesesSeguro calcula 1 mes atrás en hora de Chile sin desbordar día 31', () => {
  // 22-12-2026 22:39 CLT equivale a 23-12-2026 01:39 UTC
  const nocheDic22 = new Date('2026-12-23T01:39:00Z');
  assert.equal(formatearFechaChile(nocheDic22), '22-12-2026');
  assert.equal(restarMesesSeguro(nocheDic22, 1), '22-11-2026');

  // 31 de marzo -> febrero (28 días en 2026, 29 en 2024 bisiesto)
  assert.equal(restarMesesSeguro(new Date('2026-03-31T15:00:00Z'), 1), '28-02-2026');
  assert.equal(restarMesesSeguro(new Date('2024-03-31T15:00:00Z'), 1), '29-02-2024');

  // Cambio de año (enero -> diciembre del año anterior)
  assert.equal(restarMesesSeguro(new Date('2026-01-15T15:00:00Z'), 1), '15-12-2025');
});

test('formatearTimestampArchivoChile genera formato seguro para nombres de archivo', () => {
  const fecha = new Date('2026-12-23T01:39:41Z'); // 22-12-2026 22:39:41 CLT
  assert.equal(formatearTimestampArchivoChile(fecha), '22-12-2026 22_39_41');
});

test('esUrlBloqueadaTerceros bloquea HubSpot y trackers sin falsos positivos', () => {
  assert.equal(
    esUrlBloqueadaTerceros('https://app.hubspot.com/conversations-visitor/5032552/threads/utk/abc'),
    true
  );
  assert.equal(esUrlBloqueadaTerceros('https://js.hs-scripts.com/5032552.js'), true);
  assert.equal(esUrlBloqueadaTerceros('https://api.usemessages.com/v1/chat'), true);

  assert.equal(esUrlBloqueadaTerceros('https://cl.iconstruye.com/includes/default.aspx'), false);
  assert.equal(esUrlBloqueadaTerceros('https://apps.iconstruye.com/ichub/recepcion.aspx'), false);
  assert.equal(esUrlBloqueadaTerceros('https://cl.iconstruye.com/page?ref=hubspot.com'), false);
});

test('validarArchivoExcel valida tamaño mínimo y firma ZIP/XLSX PK', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-test-'));
  try {
    const xlsxValido = path.join(tmpDir, 'valido.xlsx');
    const bufferValido = Buffer.alloc(12000, 0);
    Buffer.from([0x50, 0x4b, 0x03, 0x04]).copy(bufferValido, 0);
    fs.writeFileSync(xlsxValido, bufferValido);
    assert.equal(validarArchivoExcel(xlsxValido, 10000).size, 12000);

    const htmlDisfrazado = path.join(tmpDir, 'error.xlsx');
    const bufferHtml = Buffer.concat([
      Buffer.from('<html><body>Error 500</body></html>'),
      Buffer.alloc(12000, 0x20)
    ]);
    fs.writeFileSync(htmlDisfrazado, bufferHtml);
    assert.throws(() => validarArchivoExcel(htmlDisfrazado, 10000), /XLSX\/ZIP válido/i);

    const archivoPequeno = path.join(tmpDir, 'chico.xlsx');
    fs.writeFileSync(archivoPequeno, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    assert.throws(() => validarArchivoExcel(archivoPequeno, 10000), /corrupto o incompleto/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('clicResiliente usa fallback DOM si un iframe intercepta eventos de puntero', async () => {
  let domClickEjecutado = false;
  let overlaysLimpiados = 0;

  const pageMock = {
    async evaluate() {
      overlaysLimpiados += 1;
    }
  };
  const scopeMock = {
    async evaluate() {
      overlaysLimpiados += 1;
    }
  };
  const locatorMock = {
    async waitFor() {},
    async scrollIntoViewIfNeeded() {},
    async click() {
      throw new Error('subtree intercepts pointer events');
    },
    async evaluate(fn) {
      return fn({
        click() {
          domClickEjecutado = true;
        }
      });
    }
  };

  await clicResiliente(locatorMock, scopeMock, pageMock, {
    descripcion: 'botón Buscar iHub',
    clickTimeout: 50,
    pausaFallbackMs: 0,
    logger: () => {}
  });

  assert.equal(domClickEjecutado, true);
  assert.ok(overlaysLimpiados >= 4);
});

test('detectarFrame localiza el frame coincidente y esperarRedEstable tolera timeouts', async () => {
  const frameObjetivo = {
    name: () => 'detalle',
    locator: (sel) => ({
      count: async () => (sel === '#range-desde' ? 1 : 0)
    })
  };
  const frameVacio = {
    name: () => 'menu',
    locator: () => ({ count: async () => 0 })
  };

  const pageMock = {
    frames: () => [frameVacio, frameObjetivo],
    waitForLoadState: async () => {
      throw new Error('Timeout');
    }
  };

  const encontrado = await detectarFrame(pageMock, ['text=Limpiar filtros', '#range-desde'], 2, 1);
  assert.equal(encontrado.name(), 'detalle');
  await esperarRedEstable(pageMock, 10);
});

test('subirArchivoADrive reintenta ante HTTP 503 y falla claro si recibe HTML o 401', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-test-'));
  const archivo = path.join(tmpDir, 'test.xlsx');
  fs.writeFileSync(archivo, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]));

  const prevUrl = process.env.GAS_WEBAPP_URL;
  const prevToken = process.env.WEBHOOK_SECRET_TOKEN;
  const prevFetch = global.fetch;

  process.env.GAS_WEBAPP_URL = 'https://script.google.com/macros/s/test/exec';
  process.env.WEBHOOK_SECRET_TOKEN = 'secret-test';

  try {
    // 1) Reintento 503 -> 200 JSON
    let llamadas = 0;
    global.fetch = async () => {
      llamadas += 1;
      if (llamadas === 1) {
        return { ok: false, status: 503, text: async () => 'Service Unavailable' };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ success: true, fileId: 'abc123', fileName: 'test.xlsx', fileSize: 6 })
      };
    };

    const res = await subirArchivoADrive(archivo, { maxIntentos: 2, esperaBaseMs: 1 });
    assert.equal(llamadas, 2);
    assert.equal(res.fileId, 'abc123');

    // 2) Respuesta HTML 200 sin reintentar
    let llamadasHtml = 0;
    global.fetch = async () => {
      llamadasHtml += 1;
      return { ok: true, status: 200, text: async () => '<!DOCTYPE html><html>Login</html>' };
    };
    await assert.rejects(
      () => subirArchivoADrive(archivo, { maxIntentos: 3, esperaBaseMs: 1 }),
      /no-JSON/i
    );
    assert.equal(llamadasHtml, 1);

    // 3) Error 401 sin reintentar
    let llamadas401 = 0;
    global.fetch = async () => {
      llamadas401 += 1;
      return { ok: false, status: 401, text: async () => 'Unauthorized' };
    };
    await assert.rejects(
      () => subirArchivoADrive(archivo, { maxIntentos: 3, esperaBaseMs: 1 }),
      /Error HTTP 401/
    );
    assert.equal(llamadas401, 1);
  } finally {
    global.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.GAS_WEBAPP_URL;
    else process.env.GAS_WEBAPP_URL = prevUrl;
    if (prevToken === undefined) delete process.env.WEBHOOK_SECRET_TOKEN;
    else process.env.WEBHOOK_SECRET_TOKEN = prevToken;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
