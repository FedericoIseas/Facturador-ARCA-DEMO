/**
 * Bot de Telegram — Factura C de Servicios AFIP/ARCA
 *
 * Cambios vs versión anterior:
 *  - Solo responde al TELEGRAM_USER_ID configurado en .env
 *  - Modo webhook en producción (compatible con Render free tier)
 *  - DB persistente en MongoDB Atlas (no se pierde con reinicios)
 *  - Modo polling en desarrollo (sin cambios en el flujo)
 */

import 'dotenv/config';
import TelegramBot from 'node-telegram-bot-api';
import Afip from '@afipsdk/afip.js';
import { MongoClient } from 'mongodb';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Configuración ────────────────────────────────────────────────────────────
const IS_PROD       = process.env.NODE_ENV === 'production';
const PORT          = process.env.PORT || 3000;
const ALLOWED_ID    = parseInt(process.env.TELEGRAM_USER_ID); // tu user ID de Telegram

// ─── Guard: ignorar cualquier mensaje de otro usuario ─────────────────────────
function isAllowed(fromId) {
  return fromId === ALLOWED_ID;
}

// ─── MongoDB ──────────────────────────────────────────────────────────────────
let col; // colección única "data" con documentos _id: 'config' y _id: 'clientes'

async function connectMongo() {
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  col = client.db('facturacionbot').collection('data');
  console.log('MongoDB conectado.');
}

async function loadDb() {
  const config   = await col.findOne({ _id: 'config' })  || { _id: 'config' };
  const clientesDoc = await col.findOne({ _id: 'clientes' }) || { _id: 'clientes', lista: [] };
  return { config, clientes: clientesDoc.lista };
}

async function saveConfig(config) {
  await col.replaceOne({ _id: 'config' }, { _id: 'config', ...config }, { upsert: true });
}

async function saveClientes(clientes) {
  await col.replaceOne({ _id: 'clientes' }, { _id: 'clientes', lista: clientes }, { upsert: true });
}

// ─── LOG ─────────────────────────────────────────────────────────────────────
const LOG_PATH = path.join(__dirname, 'bot.log');

function log(nivel, accion, detalle = {}) {
  const ts = new Date().toISOString();
  const linea = JSON.stringify({ ts, nivel, accion, ...detalle }) + '\n';
  try { fs.appendFileSync(LOG_PATH, linea, 'utf8'); } catch {}
  console.log(`[${ts}] [${nivel}] ${accion}`, Object.keys(detalle).length ? detalle : '');
}

function limpiarLogAntiguo() {
  if (!fs.existsSync(LOG_PATH)) return;
  const limite = new Date();
  limite.setMonth(limite.getMonth() - 2);
  const lineas = fs.readFileSync(LOG_PATH, 'utf8').split('\n').filter(Boolean);
  const recientes = lineas.filter(l => {
    try { return new Date(JSON.parse(l).ts) >= limite; } catch { return false; }
  });
  fs.writeFileSync(LOG_PATH, recientes.join('\n') + (recientes.length ? '\n' : ''), 'utf8');
}
limpiarLogAntiguo();
setInterval(limpiarLogAntiguo, 24 * 60 * 60 * 1000);

// ─── AFIP ────────────────────────────────────────────────────────────────────
let cert, key;
// Opción A: archivos en disco (para desarrollo local)
if (process.env.AFIP_CERT_PATH && process.env.AFIP_KEY_PATH) {
  cert = fs.readFileSync(path.resolve(process.env.AFIP_CERT_PATH), { encoding: 'utf8' });
  key  = fs.readFileSync(path.resolve(process.env.AFIP_KEY_PATH),  { encoding: 'utf8' });
  console.log('Certificado cargado desde archivo.');
}
// Opción B: variables de entorno (para Render, donde no hay filesystem persistente)
else if (process.env.AFIP_CERT && process.env.AFIP_KEY) {
  cert = process.env.AFIP_CERT.replace(/\\n/g, '\n');
  key  = process.env.AFIP_KEY.replace(/\\n/g, '\n');
  console.log('Certificado cargado desde variables de entorno.');
} else {
  console.warn('Sin certificado configurado.');
}

const afip = new Afip({
  CUIT:         parseInt(process.env.AFIP_CUIT),
  access_token: process.env.AFIP_ACCESS_TOKEN,
  production:   process.env.AFIP_ENV === 'prod',
  ...(cert && key ? { cert, key } : {}),
});

// ─── Bot: webhook en prod, polling en dev ────────────────────────────────────
let bot;

async function initBot() {
  await connectMongo();

  if (IS_PROD) {
    // En Render, RENDER_EXTERNAL_URL es algo como https://mi-bot.onrender.com
    const webhookUrl = `${process.env.RENDER_EXTERNAL_URL}/webhook/${process.env.TELEGRAM_TOKEN}`;
    bot = new TelegramBot(process.env.TELEGRAM_TOKEN);

    // Servidor Express para recibir los webhooks de Telegram
    const app = express();
    app.use(express.json());

    // Endpoint que Telegram llama con cada mensaje
    app.post(`/webhook/${process.env.TELEGRAM_TOKEN}`, (req, res) => {
      bot.processUpdate(req.body);
      res.sendStatus(200);
    });

    // Health check para que Render sepa que el servicio está vivo
    app.get('/', (req, res) => res.send('OK'));

    app.listen(PORT, async () => {
      await bot.setWebHook(webhookUrl);
      console.log(`Bot en webhook: ${webhookUrl}`);
    });

  } else {
    bot = new TelegramBot(process.env.TELEGRAM_TOKEN, { polling: true });
    console.log('Bot en modo polling (dev).');
  }

  registrarHandlers();
  log('INFO', 'bot_iniciado', { modo: IS_PROD ? 'webhook' : 'polling', env: process.env.AFIP_ENV });
}

// ─── Sesiones en memoria ──────────────────────────────────────────────────────
const sessions = {};
function getSession(id) {
  if (!sessions[id]) sessions[id] = { step: null, data: {} };
  return sessions[id];
}
function clearSession(id) { sessions[id] = { step: null, data: {} }; }

// ─── Catálogos ───────────────────────────────────────────────────────────────
const SITUACIONES_FISCALES = {
  sf1: { label: 'IVA Responsable Inscripto',  condIVA: 1, docTipo: 80 },
  sf2: { label: 'IVA Resp. No Inscripto',     condIVA: 2, docTipo: 80 },
  sf3: { label: 'IVA Exento',                 condIVA: 4, docTipo: 80 },
  sf4: { label: 'Consumidor Final',           condIVA: 5, docTipo: 99 },
  sf5: { label: 'Responsable Monotributo',    condIVA: 6, docTipo: 80 },
  sf6: { label: 'Proveedor del Exterior',     condIVA: 8, docTipo: 80 },
  sf7: { label: 'Cliente del Exterior',       condIVA: 9, docTipo: 80 },
};

// ─── Helpers ─────────────────────────────────────────────────────────────────
function formatCuit(c) {
  c = c.toString().replace(/\D/g, '');
  if (c.length !== 11) return c;
  return `${c.slice(0,2)}-${c.slice(2,10)}-${c.slice(10)}`;
}
function inlineKb(rows) {
  return { reply_markup: { inline_keyboard: rows.map(([l,d]) => [{ text: l, callback_data: d }]) } };
}
function cancelKb() {
  return inlineKb([['❌ Cancelar factura', 'fact:cancelar']]);
}
function ack(q, txt) {
  bot.answerCallbackQuery(q.id);
  if (txt) bot.editMessageText(txt, { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {});
}
function parseDate(s) {
  const m = s.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return { ok: false };
  const [, dd, mm, yyyy] = m.map(Number);
  if (dd < 1 || dd > 31 || mm < 1 || mm > 12 || yyyy < 2000) return { ok: false };
  return {
    ok:      true,
    afipInt: parseInt(`${yyyy}${String(mm).padStart(2,'0')}${String(dd).padStart(2,'0')}`),
    display: `${String(dd).padStart(2,'0')}/${String(mm).padStart(2,'0')}/${yyyy}`,
  };
}
function todayParsed() {
  // Forzar zona horaria de Argentina (UTC-3, sin DST)
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const [yyyy, mm, dd] = d.toISOString().split('T')[0].split('-');
  return { ok: true, afipInt: parseInt(`${yyyy}${mm}${dd}`), display: `${dd}/${mm}/${yyyy}` };
}
function randomPrice() {
  return (Math.floor(Math.random() * 151) + 50) * 10;
}
function askFecha(chatId, texto, cbHoy) {
  bot.sendMessage(chatId, texto,
    inlineKb([['📅 Hoy', cbHoy], ['❌ Cancelar factura', 'fact:cancelar']])
  );
}

// ─── Menú principal ───────────────────────────────────────────────────────────
async function sendMainMenu(chatId) {
  const db  = await loadDb();
  const pdv = db.config.puntoDeVenta ? `PdV ${db.config.puntoDeVenta}` : 'Sin PdV ⚠️';
  bot.sendMessage(chatId, `Menu Principal · ${pdv}`,
    inlineKb([
      ['🧾 Nueva Factura C',     'menu:factura'],
      ['👥 Gestionar clientes',  'menu:clientes'],
      ['⚙️  Configuracion',       'menu:config'],
      ['ℹ️  Estado del servidor', 'menu:status'],
    ])
  );
}

// ─── Registro de handlers (se llama después de crear el bot) ──────────────────
function registrarHandlers() {

  // ── /start /menu /logs /logsfull ────────────────────────────────────────────
  bot.onText(/\/start/, msg => {
    if (!isAllowed(msg.from.id)) return;
    clearSession(msg.chat.id);
    bot.sendMessage(msg.chat.id, 'Bot de Facturacion Electronica AFIP/ARCA');
    sendMainMenu(msg.chat.id);
  });

  bot.onText(/\/menu/, msg => {
    if (!isAllowed(msg.from.id)) return;
    clearSession(msg.chat.id);
    sendMainMenu(msg.chat.id);
  });

  bot.onText(/\/logs/, msg => {
    if (!isAllowed(msg.from.id)) return;
    if (!fs.existsSync(LOG_PATH)) return bot.sendMessage(msg.chat.id, 'Sin logs aun.');
    const lineas = fs.readFileSync(LOG_PATH, 'utf8').split('\n').filter(Boolean);
    const ultimas = lineas.slice(-20).map(l => {
      try {
        const { ts, nivel, accion, ...rest } = JSON.parse(l);
        const fecha = ts.replace('T', ' ').slice(0, 19);
        const extra = Object.entries(rest)
          .filter(([k]) => ['nro','total','receptor','error','pdv'].includes(k))
          .map(([k,v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
          .join(' ');
        return `[${fecha}] ${nivel} ${accion} ${extra}`;
      } catch { return l; }
    }).join('\n');
    bot.sendMessage(msg.chat.id, `Ultimas ${Math.min(20, lineas.length)} entradas:\n\n${ultimas}`);
  });

  bot.onText(/\/logsfull/, msg => {
    if (!isAllowed(msg.from.id)) return;
    if (!fs.existsSync(LOG_PATH)) return bot.sendMessage(msg.chat.id, 'Sin logs aun.');
    bot.sendDocument(msg.chat.id, LOG_PATH, { caption: 'Log completo' });
  });

  // ── Texto libre ─────────────────────────────────────────────────────────────
  bot.on('message', async msg => {
    if (!msg.text || msg.text.startsWith('/')) return;
    if (!isAllowed(msg.from.id)) return;

    const chatId = msg.chat.id;
    const text   = msg.text.trim();
    const s      = getSession(chatId);
    const db     = await loadDb();

    switch (s.step) {

      case 'config_pdv': {
        const n = parseInt(text);
        if (isNaN(n) || n < 1) return bot.sendMessage(chatId, 'Numero invalido:', cancelKb());
        db.config.puntoDeVenta = n;
        await saveConfig(db.config);
        clearSession(chatId);
        bot.sendMessage(chatId, `Punto de venta: ${n}`);
        return sendMainMenu(chatId);
      }
      case 'config_cuit': {
        const c = text.replace(/\D/g,'');
        if (c.length !== 11) return bot.sendMessage(chatId, 'CUIT invalido (11 digitos):', inlineKb([['❌ Cancelar','menu:main']]));
        db.config.cuit = c;
        await saveConfig(db.config);
        clearSession(chatId);
        bot.sendMessage(chatId, `CUIT: ${formatCuit(c)}`);
        return sendMainMenu(chatId);
      }
      case 'config_razon_social': {
        db.config.razonSocial = text;
        await saveConfig(db.config);
        s.step = 'config_domicilio';
        return bot.sendMessage(chatId, 'Domicilio comercial:', inlineKb([['❌ Cancelar','menu:main']]));
      }
      case 'config_domicilio': {
        db.config.domicilio = text;
        await saveConfig(db.config);
        s.step = 'config_iibb';
        return bot.sendMessage(chatId, 'Ingresos Brutos (ej: CM 901-123456-7):', inlineKb([['❌ Cancelar','menu:main']]));
      }
      case 'config_iibb': {
        db.config.iibb = text;
        await saveConfig(db.config);
        s.step = 'config_inicio_actividades';
        return bot.sendMessage(chatId, 'Inicio de actividades (dd/mm/aaaa):', inlineKb([['❌ Cancelar','menu:main']]));
      }
      case 'config_inicio_actividades': {
        const p = parseDate(text);
        if (!p.ok) return bot.sendMessage(chatId, 'Formato invalido. Usa dd/mm/aaaa:', inlineKb([['❌ Cancelar','menu:main']]));
        db.config.inicioActividades = p.display;
        await saveConfig(db.config);
        clearSession(chatId);
        bot.sendMessage(chatId, 'Datos del emisor guardados.');
        return sendMainMenu(chatId);
      }

      case 'cliente_nombre': {
        s.data.nombre = text; s.step = 'cliente_cuit';
        return bot.sendMessage(chatId, 'CUIT del cliente (11 digitos):', inlineKb([['❌ Cancelar','menu:main']]));
      }
      case 'cliente_cuit': {
        const c = text.replace(/\D/g,'');
        if (c.length !== 11) return bot.sendMessage(chatId, 'CUIT invalido:', inlineKb([['❌ Cancelar','menu:main']]));
        s.data.cuit = c; s.step = 'cliente_domicilio';
        return bot.sendMessage(chatId, 'Domicilio del cliente (o - si no aplica):', inlineKb([['❌ Cancelar','menu:main']]));
      }
      case 'cliente_domicilio': {
        s.data.domicilio = text; s.step = 'cliente_fiscal';
        return bot.sendMessage(chatId, 'Situacion fiscal:',
          inlineKb([...Object.entries(SITUACIONES_FISCALES).map(([k,v]) => [v.label, `sf:${k}`]), ['❌ Cancelar','menu:main']])
        );
      }

      case 'factura_item_desc': {
        s.data.descripcion = text; s.step = 'factura_item_precio';
        return bot.sendMessage(chatId, 'Precio total del servicio:', cancelKb());
      }
      case 'factura_item_precio_cf': {
        const p = parseFloat(text.replace(',','.'));
        if (isNaN(p) || p <= 0) return bot.sendMessage(chatId, 'Precio invalido:',
          inlineKb([[`✅ Usar $${s.data.precioSugerido}`, `usarprecio:${s.data.precioSugerido}`], ['❌ Cancelar factura','fact:cancelar']]));
        s.data.precio = p;
        return mostrarResumen(chatId, s, db);
      }
      case 'factura_item_precio': {
        const p = parseFloat(text.replace(',','.'));
        if (isNaN(p) || p <= 0) return bot.sendMessage(chatId, 'Precio invalido:', cancelKb());
        s.data.precio = p;
        return pedirFechaDesde(chatId, s);
      }

      case 'factura_fecha_desde': {
        const p = parseDate(text);
        if (!p.ok) return bot.sendMessage(chatId, 'Formato invalido. Usa dd/mm/aaaa:',
          inlineKb([['📅 Hoy','fdesde:hoy'],['❌ Cancelar factura','fact:cancelar']]));
        s.data.fechaDesde = p;
        return pedirFechaHasta(chatId, s);
      }
      case 'factura_fecha_hasta': {
        const p = parseDate(text);
        if (!p.ok) return bot.sendMessage(chatId, 'Formato invalido. Usa dd/mm/aaaa:',
          inlineKb([['📅 Hoy','fhasta:hoy'],['❌ Cancelar factura','fact:cancelar']]));
        s.data.fechaHasta = p;
        return pedirFechaVto(chatId, s);
      }
      case 'factura_fecha_vto': {
        const p = parseDate(text);
        if (!p.ok) return bot.sendMessage(chatId, 'Formato invalido. Usa dd/mm/aaaa:',
          inlineKb([['📅 Hoy','fvto:hoy'],['❌ Cancelar factura','fact:cancelar']]));
        s.data.fechaVto = p;
        return mostrarResumen(chatId, s, db);
      }

      default: break;
    }
  });

  // ── Callbacks ────────────────────────────────────────────────────────────────
  bot.on('callback_query', async q => {
    if (!isAllowed(q.from.id)) { bot.answerCallbackQuery(q.id); return; }

    const chatId = q.message.chat.id;
    const data   = q.data;
    const s      = getSession(chatId);
    const db     = await loadDb();

    if (data === 'menu:factura')  { ack(q); return startFactura(chatId, db, s); }
    if (data === 'menu:clientes') { ack(q); return menuClientes(chatId); }
    if (data === 'menu:config')   { ack(q); return menuConfig(chatId, db); }
    if (data === 'menu:status')   { ack(q); return checkStatus(chatId); }
    if (data === 'menu:main')     { ack(q); clearSession(chatId); return sendMainMenu(chatId); }

    if (data === 'cfg:pdv')    { ack(q, 'Numero de punto de venta:'); s.step = 'config_pdv'; return; }
    if (data === 'cfg:cuit')   { ack(q, 'CUIT (11 digitos):'); s.step = 'config_cuit'; return; }
    if (data === 'cfg:emisor') {
      ack(q); s.step = 'config_razon_social';
      return bot.sendMessage(chatId, 'Razon social del emisor:', inlineKb([['❌ Cancelar','menu:main']]));
    }

    if (data === 'cli:agregar')  { ack(q); s.step='cliente_nombre'; s.data={}; return bot.sendMessage(chatId,'Nombre del cliente:', inlineKb([['❌ Cancelar','menu:main']])); }
    if (data === 'cli:ver')      { ack(q); return verClientes(chatId, db); }
    if (data === 'cli:eliminar') { ack(q); return eliminarClienteMenu(chatId, db); }
    if (data.startsWith('clidel:')) {
      const id = parseInt(data.split(':')[1]);
      const nuevo = db.clientes.filter(c => c.id !== id);
      await saveClientes(nuevo);
      ack(q, 'Cliente eliminado.');
      clearSession(chatId); return sendMainMenu(chatId);
    }
    if (data.startsWith('sf:')) {
      const sf = SITUACIONES_FISCALES[data.split(':')[1]];
      if (!sf) { bot.answerCallbackQuery(q.id, { text: 'Invalido' }); return; }
      const nuevo = [...db.clientes, {
        id: Date.now(), nombre: s.data.nombre, cuit: s.data.cuit,
        domicilio: s.data.domicilio || '-', situacion: sf.label,
        condIVA: sf.condIVA, docTipo: sf.docTipo,
      }];
      await saveClientes(nuevo);
      ack(q, `Cliente guardado: ${s.data.nombre}`);
      clearSession(chatId); return sendMainMenu(chatId);
    }

    if (data === 'rx:cf') {
      ack(q);
      const precio = randomPrice();
      s.data.receptor    = { nombre:'CONSUMIDOR FINAL', cuit:'0', domicilio:'-', situacion:'Consumidor Final', condIVA:5, docTipo:99 };
      s.data.descripcion = 'Servicio de traslado';
      s.data.precioSugerido = precio;
      s.data.fechaDesde = todayParsed();
      s.data.fechaHasta = todayParsed();
      s.data.fechaVto   = todayParsed();
      s.step = 'factura_item_precio_cf';
      return bot.sendMessage(chatId,
        `Consumidor Final\nDescripcion: Servicio de traslado\nFechas: hoy\n\nPrecio sugerido: $${precio}\n\n¿Usas este precio o escribis otro?`,
        inlineKb([[`✅ Usar $${precio}`, `usarprecio:${precio}`], ['❌ Cancelar factura', 'fact:cancelar']])
      );
    }
    if (data.startsWith('rx:')) {
      const i = parseInt(data.split(':')[1]);
      if (i < 0 || i >= db.clientes.length) { bot.answerCallbackQuery(q.id, { text:'Invalido' }); return; }
      s.data.receptor = db.clientes[i];
      ack(q); s.step = 'factura_item_desc';
      return bot.sendMessage(chatId, 'Descripcion del servicio:', cancelKb());
    }

    if (data.startsWith('usarprecio:')) {
      ack(q);
      s.data.precio = parseFloat(data.split(':')[1]);
      return mostrarResumen(chatId, s, db);
    }

    if (data === 'fdesde:hoy') { ack(q); s.data.fechaDesde = todayParsed(); return pedirFechaHasta(chatId, s); }
    if (data === 'fhasta:hoy') { ack(q); s.data.fechaHasta = todayParsed(); return pedirFechaVto(chatId, s); }
    if (data === 'fvto:hoy')   { ack(q); s.data.fechaVto   = todayParsed(); return mostrarResumen(chatId, s, db); }

    if (data === 'fact:emitir')   { ack(q, 'Comunicando con AFIP/ARCA...'); return emitirFactura(chatId, s, db); }
    if (data === 'fact:cancelar') { ack(q, 'Factura cancelada.'); clearSession(chatId); return sendMainMenu(chatId); }
  });
}

// ─── Flujo fechas ─────────────────────────────────────────────────────────────
function pedirFechaDesde(chatId, s) {
  s.step = 'factura_fecha_desde';
  askFecha(chatId, 'Fecha de servicio DESDE (dd/mm/aaaa):', 'fdesde:hoy');
}
function pedirFechaHasta(chatId, s) {
  s.step = 'factura_fecha_hasta';
  askFecha(chatId, `Desde: ${s.data.fechaDesde.display}\n\nFecha HASTA (dd/mm/aaaa):`, 'fhasta:hoy');
}
function pedirFechaVto(chatId, s) {
  s.step = 'factura_fecha_vto';
  askFecha(chatId, `Hasta: ${s.data.fechaHasta.display}\n\nVencimiento de pago (dd/mm/aaaa):`, 'fvto:hoy');
}

// ─── Funciones de menú ────────────────────────────────────────────────────────
function menuConfig(chatId, db) {
  bot.sendMessage(chatId,
    `Configuracion\n\nPdV: ${db.config.puntoDeVenta||'—'}\nCUIT: ${db.config.cuit ? formatCuit(db.config.cuit) : '—'}\nRazon social: ${db.config.razonSocial||'—'}`,
    inlineKb([
      ['Punto de venta',   'cfg:pdv'],
      ['CUIT',             'cfg:cuit'],
      ['Datos del emisor', 'cfg:emisor'],
      ['Volver',           'menu:main'],
    ])
  );
}
function menuClientes(chatId) {
  bot.sendMessage(chatId, 'Clientes:',
    inlineKb([
      ['➕ Agregar',  'cli:agregar'],
      ['📋 Ver',      'cli:ver'],
      ['🗑️  Eliminar', 'cli:eliminar'],
      ['🔙 Volver',   'menu:main'],
    ])
  );
}
function verClientes(chatId, db) {
  if (!db.clientes.length) return bot.sendMessage(chatId, 'Sin clientes.');
  bot.sendMessage(chatId,
    db.clientes.map((c,i) => `${i+1}. ${c.nombre}\n   CUIT: ${formatCuit(c.cuit)}\n   ${c.situacion}`).join('\n\n')
  );
}
function eliminarClienteMenu(chatId, db) {
  if (!db.clientes.length) return bot.sendMessage(chatId, 'Sin clientes.');
  bot.sendMessage(chatId, 'Cual eliminar?',
    inlineKb([...db.clientes.map(c => [`${c.nombre} (${formatCuit(c.cuit)})`, `clidel:${c.id}`]), ['Cancelar', 'menu:main']])
  );
}
function startFactura(chatId, db, s) {
  if (!db.config.puntoDeVenta)
    return bot.sendMessage(chatId, 'Configura el punto de venta primero.');
  log('INFO', 'factura_iniciada', { chatId, pdv: db.config.puntoDeVenta });
  s.step = 'factura_receptor'; s.data = {};
  bot.sendMessage(chatId, 'Nueva Factura C — Servicios\n\nA quien le facturás?',
    inlineKb([
      ['👤 Consumidor Final', 'rx:cf'],
      ...db.clientes.map((c,i) => [c.nombre, `rx:${i}`]),
      ['❌ Cancelar', 'menu:main'],
    ])
  );
}

// ─── Resumen ──────────────────────────────────────────────────────────────────
function mostrarResumen(chatId, s, db) {
  const { receptor, descripcion, precio, fechaDesde, fechaHasta, fechaVto } = s.data;
  const hoy = todayParsed();
  const pdv = db.config.puntoDeVenta;
  const sep = '─────────────────────';

  let msg = `CONFIRMAR FACTURA C\n${sep}\n`;
  msg += `Punto de venta: ${String(pdv).padStart(4,'0')}\n`;
  msg += `Fecha emision: ${hoy.display}\n`;
  msg += `Concepto: Servicios\n${sep}\n`;
  msg += `RECEPTOR\n`;
  msg += `Nombre: ${receptor.nombre}\n`;
  if (receptor.cuit !== '0') msg += `CUIT: ${formatCuit(receptor.cuit)}\n`;
  msg += `Situacion: ${receptor.situacion}\n${sep}\n`;
  msg += `SERVICIO\n`;
  msg += `Descripcion: ${descripcion}\n`;
  msg += `Precio: $${precio.toFixed(2)}\n`;
  msg += `IVA: Sin IVA (0%)\n${sep}\n`;
  msg += `Servicio desde: ${fechaDesde.display}\n`;
  msg += `Servicio hasta: ${fechaHasta.display}\n`;
  msg += `Vto. pago:      ${fechaVto.display}\n${sep}\n`;
  msg += `TOTAL: $${precio.toFixed(2)}\n${sep}\n`;
  msg += `Una vez emitida, la factura no puede modificarse.`;

  s.step = 'factura_confirmar';
  bot.sendMessage(chatId, msg, inlineKb([
    ['✅ Emitir factura', 'fact:emitir'],
    ['❌ Cancelar',       'fact:cancelar'],
  ]));
}

// ─── Emitir ───────────────────────────────────────────────────────────────────
async function emitirFactura(chatId, s, db) {
  const { receptor, descripcion, precio, fechaDesde, fechaHasta, fechaVto } = s.data;
  const pdv = db.config.puntoDeVenta;
  const hoy = todayParsed();

  try {
    const voucherData = {
      CantReg:   1,
      PtoVta:    pdv,
      CbteTipo:  11,
      Concepto:  2,
      DocTipo:   receptor.docTipo,
      DocNro:    receptor.cuit === '0' ? 0 : parseInt(receptor.cuit),
      CbteFch:   hoy.afipInt,
      ImpTotal:  parseFloat(precio.toFixed(2)),
      ImpTotConc: 0,
      ImpNeto:   parseFloat(precio.toFixed(2)),
      ImpOpEx:   0,
      ImpIVA:    0,
      ImpTrib:   0,
      MonId:     'PES',
      MonCotiz:  1,
      CondicionIVAReceptorId: receptor.condIVA,
      FchServDesde: fechaDesde.afipInt,
      FchServHasta: fechaHasta.afipInt,
      FchVtoPago:   fechaVto.afipInt,
    };

    log('INFO', 'afip_request', { chatId, receptor: receptor.nombre, pdv, voucherData });
    console.log('voucherData:', JSON.stringify(voucherData, null, 2));

    const res = await afip.ElectronicBilling.createNextVoucher(voucherData);
    const lastVoucher = await afip.ElectronicBilling.getLastVoucher(pdv, 11);
    const nro = `${String(pdv).padStart(4,'0')}-${String(lastVoucher).padStart(8,'0')}`;

    log('INFO', 'factura_emitida', { chatId, nro, cae: res.CAE, total: precio, receptor: receptor.nombre });
    bot.sendMessage(chatId,
      `✅ FACTURA EMITIDA\n\nFactura C: ${nro}\nCAE: ${res.CAE}\nVto. CAE: ${res.CAEFchVto}\nTotal: $${precio.toFixed(2)}\n\nGenerando PDF...`
    );

    // ── PDF ──────────────────────────────────────────────────────────────────
    const [cy, cm, cd] = res.CAEFchVto.split('-');
    const caeVtoDisplay = `${cd}/${cm}/${cy}`;
    const inicioAct     = db.config.inicioActividades || '01/01/2020';
    const totalAmt      = parseFloat(precio.toFixed(2));

    const pdfBodyStr = JSON.stringify({
      file_name: `FC-${nro}-CUIT${process.env.AFIP_CUIT}-${hoy.display.replace(/\//g,'-')}.pdf`,
      template: {
        name: 'invoice-c',
        params: {
          voucher_number:             lastVoucher,
          sales_point:                parseInt(pdv, 10),
          issue_date:                 hoy.display,
          cae_due_date:               caeVtoDisplay,
          issuer_cuit:                parseInt(process.env.AFIP_CUIT, 10),
          cae:                        res.CAE,
          issuer_business_name:       db.config.razonSocial || 'SIN CONFIGURAR',
          issuer_address:             db.config.domicilio   || '-',
          issuer_iva_condition:       'Monotributo',
          issuer_gross_income:        db.config.iibb        || '-',
          issuer_activity_start_date: inicioAct,
          receiver_name:              receptor.nombre,
          receiver_address:           receptor.domicilio    || '-',
          receiver_document_type:     parseInt(receptor.docTipo, 10),
          receiver_document_number:   receptor.cuit === '0' ? 0 : parseInt(receptor.cuit, 10),
          receiver_iva_condition:     receptor.situacion,
          sale_condition:             'Contado',
          currency_id:                'ARS',
          currency_rate:              1,
          concept:                    2,
          items: [{ code:'001', description: descripcion, quantity:1, unit_price: totalAmt, subtotal: totalAmt }],
          vat_amount:         0,
          tributes_amount:    0,
          total_amount:       totalAmt,
          net_amount_taxed:   totalAmt,
          net_amount_untaxed: 0,
          exempt_amount:      0,
          billing_from:       fechaDesde.display,
          billing_to:         fechaHasta.display,
          payment_due_date:   fechaVto.display,
        },
      },
    });

    const pdfResponse = await fetch('https://app.afipsdk.com/api/v1/pdfs', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.AFIP_ACCESS_TOKEN}` },
      body:    pdfBodyStr,
    });

    if (!pdfResponse.ok) {
      const errBody = await pdfResponse.json().catch(() => ({}));
      throw Object.assign(new Error('Error PDF API'), { data: errBody });
    }

    const pdfRes = await pdfResponse.json();
    await bot.sendDocument(chatId, pdfRes.file,
      { caption: `Factura C ${nro}` },
      { filename: `factura-c-${nro}.pdf`, contentType: 'application/pdf' }
    );

    clearSession(chatId);
    sendMainMenu(chatId);

  } catch (err) {
    // Loguear el error completo para diagnóstico
    const errFull = {
      message:    err?.message,
      status:     err?.response?.status,
      statusText: err?.response?.statusText,
      data:       err?.response?.data,
      afipErrors: err?.data,
    };
    console.error('Error completo:', JSON.stringify(errFull, null, 2));
    log('ERROR', 'factura_error', { chatId, ...errFull });

    // Armar mensaje legible
    let detail = 'Error desconocido';
    if (err?.response?.data)          detail = JSON.stringify(err.response.data, null, 2);
    else if (err?.data?.data_errors)  detail = JSON.stringify(err.data.data_errors, null, 2);
    else if (err?.message)            detail = err.message;

    clearSession(chatId);
    bot.sendMessage(chatId, `❌ Error:\n${detail}`);
    sendMainMenu(chatId);
  }
}

async function checkStatus(chatId) {
  try {
    const st = await afip.ElectronicBilling.getServerStatus();
    bot.sendMessage(chatId, `Estado AFIP\nApp: ${st.AppServer}\nDB: ${st.DbServer}\nAuth: ${st.AuthServer}`);
  } catch(e) {
    bot.sendMessage(chatId, `Error: ${e.message}`);
  }
  sendMainMenu(chatId);
}

// ─── Arrancar ─────────────────────────────────────────────────────────────────
initBot().catch(err => { console.error('Error al iniciar:', err); process.exit(1); });
