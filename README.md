# 🤖 Bot de Facturación Electrónica AFIP/ARCA

Bot de Telegram para emitir facturas electrónicas a través de la API de AFIP/ARCA usando [AfipSDK](https://docs.afipsdk.com/).

---

## 📋 Funcionalidades

- **🧾 Emitir facturas** A, B y C con múltiples ítems, IVA discriminado y CAE automático.
- **👥 Clientes frecuentes**: guardá CUIT, nombre y situación fiscal para reusar en cada factura.
- **⚙️ Configuración** del punto de venta desde el propio bot.
- **ℹ️ Estado del servidor** AFIP en tiempo real.

---

## 🚀 Instalación

### 1. Prerequisitos

- Node.js 18 o superior
- Una cuenta en [AfipSDK](https://afipsdk.com/) (o certificado/key propios para producción)
- Un bot de Telegram (crear con [@BotFather](https://t.me/BotFather))

### 2. Instalá las dependencias

```bash
npm install
```

### 3. Configurá el `.env`

Copiá `.env.example` a `.env` y completá los valores:

```bash
cp .env.example .env
```

```env
TELEGRAM_TOKEN=tu_token_del_bot
AFIP_CUIT=20123456789
AFIP_ENV=dev
```

### 4. Certificado AFIP (para producción)

Para producción necesitás un certificado y clave privada de ARCA. Seguí la guía:
https://docs.afipsdk.com/siguientes-pasos/ir-a-produccion

Colocá los archivos en el proyecto y configurá `afip.js` en `bot.js`:

```js
const afip = new Afip({
  CUIT: process.env.AFIP_CUIT,
  environment: 'production',
  cert: 'cert.pem',     // ruta al certificado
  key: 'key.pem',       // ruta a la clave privada
});
```

### 5. Iniciá el bot

```bash
npm start
```

---

## 📱 Uso del bot

### Comandos
- `/start` — Muestra el menú principal
- `/menu` — Vuelve al menú principal desde cualquier punto

### Flujo de emisión de factura

1. Elegís **🧾 Nueva factura**
2. Seleccionás el receptor: un cliente frecuente o **Consumidor Final**
3. Elegís el tipo de comprobante (A, B o C)
4. Elegís el concepto (Productos / Servicios / Ambos)
5. Cargás los ítems: descripción, precio unitario, cantidad y alícuota de IVA
6. Confirmás y el bot emite la factura, devolviendo el **número de comprobante** y el **CAE**

### Gestión de clientes

Desde **👥 Gestionar clientes** podés:
- Agregar clientes con CUIT, nombre y situación fiscal
- Ver la lista completa
- Eliminar un cliente

---

## 🗂️ Estructura del proyecto

```
bot-facturacion/
├── bot.js          # Lógica principal del bot
├── db.json         # Base de datos local (se crea automáticamente)
├── package.json
├── .env            # Variables de entorno (no commitear)
└── .env.example    # Ejemplo de configuración
```

---

## ⚠️ Consideraciones importantes

- En modo **desarrollo (`dev`)** siempre se usa el punto de venta `1` (testing de AFIP). El bot te puede dejar configurar otro número, pero AFIP lo ignora en testing.
- En producción, el punto de venta debe estar dado de alta en ARCA antes de usarlo.
- Los datos de clientes se guardan en `db.json` (local). Para producción considerá usar una base de datos real (SQLite, PostgreSQL, etc.).
- Este bot no genera PDF de la factura. Para eso podés integrar el servicio de [Crear PDF de AfipSDK](https://docs.afipsdk.com/siguientes-pasos/web-services/factura-electronica/crear-pdf).

---

## 📚 Recursos

- [Documentación AfipSDK](https://docs.afipsdk.com/)
- [Factura Electrónica - AfipSDK](https://docs.afipsdk.com/siguientes-pasos/web-services/factura-electronica)
- [Ir a producción](https://docs.afipsdk.com/siguientes-pasos/ir-a-produccion)
