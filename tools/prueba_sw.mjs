/* Prueba de la navegación en sw.js. Node puro, sin paquetes.

   Uso (desde cualquier carpeta):  node tools/prueba_sw.mjs [ruta/a/otro/sw.js]
   Sale con código 1 si algún caso falla.

   Por qué existe: tests.html no puede cubrir el service worker, porque su servidor
   (tools/servidor_pruebas.py) responde 404 a sw.js a propósito. Aquí se ejecuta el sw.js
   real en node:vm, con caches, fetch, Response y temporizadores simulados. El reloj es
   virtual: "6 segundos" de red lenta no se esperan de verdad.

   tools/ no se publica (pages.yml copia solo una lista permitida). */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const RUTA_SW = process.argv[2] || fileURLToPath(new URL('../sw.js', import.meta.url));
const FUENTE = readFileSync(RUTA_SW, 'utf8');
const ORIGEN = 'https://telora.test/';
const APP = ORIGEN + 'index.html';
const LIMITE = 1200;   // lo pactado; a propósito no se lee de sw.js

const rechazosSueltos = [];
process.on('unhandledRejection', e => rechazosSueltos.push(e));

// Vacía las microtareas pendientes (setImmediate corre después de todas ellas).
const vaciar = () => new Promise(r => setImmediate(r));

// Como la real en lo que importa: el cuerpo se lee una sola vez y no se clona ya leído.
// `descarga` es la promesa de que el cuerpo termine de bajar; los clones la comparten.
class Respuesta {
  constructor(cuerpo = '', { status = 200, statusText = '', headers = {}, type = 'default', descarga = Promise.resolve() } = {}) {
    Object.assign(this, { cuerpo, status, statusText, headers, type, descarga, bodyUsed: false });
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  clone() {
    if (this.bodyUsed) throw new TypeError('clone() con el cuerpo ya leído');
    return new Respuesta(this.cuerpo, this);
  }
  leer() {
    if (this.bodyUsed) throw new TypeError('cuerpo ya leído');
    this.bodyUsed = true;
    return this.cuerpo;
  }
  async arrayBuffer() {
    const cuerpo = this.leer();
    await this.descarga;
    return new TextEncoder().encode(cuerpo).buffer;
  }
}

/* red: { ms, status, cuerpo } o { ms, error: true }. `ms` es lo que tarda en responder;
   con `descarga` (ms) el cuerpo termina de bajar después, y con `corte: true` se corta ahí.
   copias: { urlAbsoluta: cuerpo } ya guardadas. fallaPut / fallaOpen: caché defectuosa. */
async function navegar(ruta, { red, copias = {}, fallaPut = false, fallaOpen = false }) {
  let ahora = 0, idTimer = 0;
  const timers = new Map();
  const programar = (fn, ms = 0) => { timers.set(++idTimer, { fn, en: ahora + ms }); return idTimer; };

  const almacen = new Map(Object.entries(copias).map(([k, v]) => [k, new Respuesta(v, { type: 'basic' })]));
  const clave = r => new URL(typeof r === 'string' ? r : r.url, ORIGEN).href;
  const cache = {
    async match(r) { return almacen.get(clave(r))?.clone(); },
    async put(r, res) {
      if (fallaPut) throw new Error('QuotaExceededError');
      const cuerpo = res.leer();
      await res.descarga;   // como la real: guarda solo si el cuerpo llegó completo
      almacen.set(clave(r), new Respuesta(cuerpo, res));
    },
    async addAll() {}
  };

  const bajarCuerpo = () => {
    if (red.descarga === undefined) return undefined;
    const descarga = new Promise((ok, mal) => programar(() => red.corte
      ? mal(new TypeError('network error')) : ok(), red.descarga));
    descarga.catch(() => {});   // solo cuentan los rechazos que deje sueltos sw.js
    return descarga;
  };

  let fetches = 0;
  const manejadores = {};
  const self = {
    location: new URL(ORIGEN + 'sw.js'),
    registration: { scope: ORIGEN },
    addEventListener: (tipo, fn) => { manejadores[tipo] = fn; }
  };
  vm.runInNewContext(FUENTE, {
    self, URL, Response: Respuesta, console,
    caches: { open: async () => { if (fallaOpen) throw new Error('caché dañada'); return cache; } },
    fetch: () => {
      fetches++;
      return new Promise((ok, mal) => programar(() => red.error
        ? mal(new TypeError('Failed to fetch'))
        : ok(new Respuesta(red.cuerpo ?? 'red', { status: red.status ?? 200, type: 'basic', descarga: bajarCuerpo() })), red.ms));
    },
    setTimeout: programar,
    clearTimeout: id => { timers.delete(id); }
  }, { filename: RUTA_SW });

  let promesa, enManejador = true, esperas = 0;
  manejadores.fetch({
    request: { url: new URL(ruta, ORIGEN).href, method: 'GET', mode: 'navigate' },
    respondWith: p => { promesa = Promise.resolve(p); },
    waitUntil: () => {
      if (!enManejador) throw new Error('waitUntil() fuera del manejador síncrono');
      esperas++;
    }
  });
  enManejador = false;
  assert.ok(promesa, 'el SW no llamó a respondWith()');

  const r = { fetches: 0, esperas, guardado: url => almacen.get(url)?.cuerpo };
  promesa.then(res => {
    // La página lee el cuerpo apenas llega: delata un clone() tardío.
    Object.assign(r, { status: res.status, cuerpo: res.leer(), ms: ahora, timersAlResponder: timers.size });
    r.guardadoAlResponder = almacen.get(APP)?.cuerpo;
  }).catch(e => { r.error = e; });

  // Avanza el reloj virtual de temporizador en temporizador hasta que no quede ninguno.
  await vaciar();
  while (timers.size) {
    const [id, t] = [...timers].sort((a, b) => a[1].en - b[1].en || a[0] - b[0])[0];
    timers.delete(id);
    ahora = t.en;
    t.fn();
    await vaciar();
  }
  r.fetches = fetches;
  if (r.error) throw r.error;
  assert.notEqual(r.status, undefined, 'la navegación terminó sin respuesta');
  return r;
}

const conCopia = { [APP]: 'copia' };
const casos = [
  ['a', 'red rápida: sirve la red y actualiza la caché', async () => {
    const r = await navegar('./', { red: { ms: 100 }, copias: conCopia });
    assert.equal(r.cuerpo, 'red');
    assert.equal(r.ms, 100);
    assert.equal(r.guardado(APP), 'red');
    assert.equal(r.timersAlResponder, 0, 'quedó el temporizador sin limpiar');
  }],
  ['b', 'red que supera el límite: sirve la copia y guarda la respuesta tardía', async () => {
    const r = await navegar('./', { red: { ms: 6000 }, copias: conCopia });
    assert.equal(r.cuerpo, 'copia');
    assert.equal(r.ms, LIMITE);
    assert.equal(r.guardadoAlResponder, 'copia');
    assert.equal(r.guardado(APP), 'red', 'la respuesta tardía no se guardó');
    assert.equal(r.esperas, 1, 'falta waitUntil(): el navegador podría matar el SW antes de guardar');
  }],
  ['c', 'red caída: sirve la copia', async () => {
    const r = await navegar('./', { red: { ms: 50, error: true }, copias: conCopia });
    assert.equal(r.cuerpo, 'copia');
    assert.equal(r.ms, 50);
    assert.equal(r.timersAlResponder, 0, 'quedó el temporizador sin limpiar');
    // Copia guardada solo bajo './' (el precache guarda ambas rutas).
    const raiz = await navegar('./', { red: { ms: 50, error: true }, copias: { [ORIGEN]: 'copia raíz' } });
    assert.equal(raiz.cuerpo, 'copia raíz');
  }],
  ['d', '503 con copia: sirve la copia y no guarda el 503', async () => {
    const r = await navegar('./', { red: { ms: 100, status: 503, cuerpo: 'error' }, copias: conCopia });
    assert.equal(r.status, 200);
    assert.equal(r.cuerpo, 'copia');
    assert.equal(r.ms, 100);
    assert.equal(r.guardado(APP), 'copia');
  }],
  ['e', '404: se devuelve tal cual y no se guarda', async () => {
    const r = await navegar('./', { red: { ms: 100, status: 404, cuerpo: 'no está' }, copias: conCopia });
    assert.equal(r.status, 404);
    assert.equal(r.cuerpo, 'no está');
    assert.equal(r.guardado(APP), 'copia');
  }],
  ['f', 'sin copia y red lenta: espera la red', async () => {
    const r = await navegar('./', { red: { ms: 6000 } });
    assert.equal(r.cuerpo, 'red');
    assert.equal(r.ms, 6000);
    assert.equal(r.guardado(APP), 'red');
  }],
  ['g', 'sin copia y sin red: 504', async () => {
    const r = await navegar('./', { red: { ms: 50, error: true } });
    assert.equal(r.status, 504);
  }],
  ['h', 'privacidad.html lenta: espera la red y se guarda bajo su propia URL', async () => {
    const r = await navegar('./privacidad.html', { red: { ms: 6000, cuerpo: 'privacidad' }, copias: conCopia });
    assert.equal(r.cuerpo, 'privacidad');
    assert.equal(r.ms, 6000);
    assert.equal(r.guardado(ORIGEN + 'privacidad.html'), 'privacidad');
    assert.equal(r.guardado(APP), 'copia');
    // Sin red: su copia propia si existe; si no, la página «Sin conexión». Nunca la app.
    const caida = { ms: 50, error: true };
    const propia = await navegar('./privacidad.html', { red: caida, copias: { ...conCopia, [ORIGEN + 'privacidad.html']: 'guardada' } });
    assert.equal(propia.cuerpo, 'guardada');
    const nada = await navegar('./privacidad.html', { red: caida, copias: conCopia });
    assert.equal(nada.status, 503);
    assert.match(nada.cuerpo, /Sin conexión/);
  }],
  ['i', './?x=1 (regreso del login): se trata como la app', async () => {
    const r = await navegar('./?x=1', { red: { ms: 100 }, copias: conCopia });
    assert.equal(r.cuerpo, 'red');
    assert.equal(r.guardado(APP), 'red');
    assert.equal(r.guardado(ORIGEN + '?x=1'), undefined);
    const caida = await navegar('./?x=1', { red: { ms: 50, error: true }, copias: conCopia });
    assert.equal(caida.cuerpo, 'copia');
  }],
  ['j', 'un solo fetch por navegación', async () => {
    for (const ruta of ['./', './index.html', './privacidad.html'])
      for (const copias of [conCopia, {}])
        for (const red of [{ ms: 100 }, { ms: 6000 }, { ms: 50, error: true }, { ms: 100, status: 503 }])
          assert.equal((await navegar(ruta, { red, copias })).fetches, 1, `${ruta} ${JSON.stringify(red)}`);
  }],
  // Adicionales: una caché defectuosa nunca puede dejar la app sin abrir.
  ['k', 'falla al guardar: la respuesta de la red llega igual', async () => {
    const r = await navegar('./', { red: { ms: 100 }, copias: conCopia, fallaPut: true });
    assert.equal(r.cuerpo, 'red');
  }],
  ['l', 'la caché no abre: sirve la red, o 504 si tampoco hay red', async () => {
    assert.equal((await navegar('./', { red: { ms: 100 }, fallaOpen: true })).cuerpo, 'red');
    assert.equal((await navegar('./', { red: { ms: 50, error: true }, fallaOpen: true })).status, 504);
  }],
  // El límite cubre la descarga completa, no solo el inicio de la respuesta.
  ['m', 'respuesta rápida, descarga lenta: sirve la copia y guarda la versión completa', async () => {
    const r = await navegar('./', { red: { ms: 200, descarga: 6000 }, copias: conCopia });
    assert.equal(r.cuerpo, 'copia');
    assert.equal(r.ms, LIMITE);
    assert.equal(r.guardadoAlResponder, 'copia');
    assert.equal(r.guardado(APP), 'red', 'la versión completa no se guardó');
    assert.equal(r.fetches, 1);
  }],
  ['n', 'descarga cortada antes del límite: sirve la copia y no guarda nada', async () => {
    const r = await navegar('./', { red: { ms: 200, descarga: 300, corte: true }, copias: conCopia });
    assert.equal(r.cuerpo, 'copia');
    assert.equal(r.ms, 500);
    assert.equal(r.guardado(APP), 'copia');
    assert.equal(r.fetches, 1);
  }],
  ['o', 'sin copia y descarga lenta: entrega la respuesta sin esperar el cuerpo', async () => {
    const r = await navegar('./', { red: { ms: 200, descarga: 6000 } });
    assert.equal(r.cuerpo, 'red');
    assert.equal(r.ms, 200);
    assert.equal(r.guardado(APP), 'red');
    // Si además se corta, no debe quedar guardada a medias ni dejar rechazos sueltos.
    const corte = await navegar('./', { red: { ms: 200, descarga: 300, corte: true } });
    assert.equal(corte.ms, 200);
    assert.equal(corte.guardado(APP), undefined);
  }]
];

let fallas = 0;
for (const [id, nombre, prueba] of casos) {
  rechazosSueltos.length = 0;
  try {
    await prueba();
    await vaciar();
    assert.equal(rechazosSueltos.length, 0, `promesa rechazada sin manejar: ${rechazosSueltos[0]}`);
    console.log(`OK    ${id}) ${nombre}`);
  } catch (e) {
    fallas++;
    console.log(`FALLA ${id}) ${nombre}\n      ${String(e.message).replace(/\s*\n\s*/g, ' ')}`);
  }
}
console.log(`\n${casos.length - fallas}/${casos.length} casos en verde`);
process.exitCode = fallas ? 1 : 0;
