# Arquitectura y estructura

## Vista general

El producto es un sitio estático, sin CMS, framework de interfaz ni servidor
propio. GitHub Pages sirve las páginas y recursos estáticos. El backend de
captación de referencia está en Google Apps Script y escribe en Google Sheets;
es un servicio separado, con despliegue y configuración independientes del
repositorio.

Esta descripción refleja los archivos versionados. No confirma el estado ni la
versión desplegada de GitHub Pages, Apps Script o Sheets.

## Componentes

| Ruta | Responsabilidad |
|---|---|
| `index.html` | Página principal, metadatos, contenido, formulario, consentimiento y carga de scripts. |
| `privacidad.html` | Política publicada de tratamiento de datos. Su texto no constituye verificación legal independiente. |
| `404.html` | Página estática de error. |
| `css/styles.css`, `css/privacidad.css` | Presentación del sitio y la política. |
| `js/config.js` | Valores base seguros: endpoint vacío, registro y analítica no disponible. |
| `js/form-core.js` | Saneamiento, validación cliente, firma SHA-256, clave idempotente, payload y enlace genérico de WhatsApp. |
| `js/registry.js` | POST al Web App, timeout, lectura JSON y validación de respuesta. |
| `js/main.js` | Interacción de UI, honeypot, consentimiento, reintento y secuencia de registro/WhatsApp. |
| `js/analytics.js` | Consentimiento analítico independiente, carga condicional de GA4 y eventos limitados a WhatsApp/consultas confirmadas. |
| `js/config-qa.local.js` | Configuración local ignorada por Git. `index.html` solo la carga desde localhost con `nmcQa=1`; no copiarla al sitio público. |
| `integracion/apps-script/Code.gs` | Backend de referencia: validación, bloqueo, idempotencia, escritura y respuesta JSON. |
| `scripts/build-public-site.mjs` | Crea y verifica el artefacto mediante una lista explícita de archivos. |
| `.github/workflows/pages.yml` | Pruebas/build en PR y publicación manual confirmada desde `main`. |
| `pruebas/` | Pruebas Node y harnesses de navegador local. |
| `CNAME`, `robots.txt`, `sitemap.xml`, `.nojekyll` | Archivos de dominio e indexación incluidos en la lista pública del builder. |
| `img/` | Logotipo, iconos e imágenes del sitio. |

No hay `package.json` en la raíz y las pruebas utilizan módulos incluidos con
Node.js; no se necesita instalar dependencias npm.

## Carga de scripts

En `index.html`, el orden es configuración, posible override local de QA,
`form-core.js`, `analytics.js`, `registry.js` y `main.js`. `privacidad.html`
carga su propia configuración y el mismo módulo de analítica para permitir
gestionar el consentimiento en ambas páginas. El override de QA
requiere hostname local y el parámetro `nmcQa=1`; la configuración de producción
no se obtiene de ese archivo. El builder no lo incluye en el artefacto.

## Recorrido del formulario

1. La página solicita nombre, teléfono, correo, área de consulta y autorización
   expresa. No existe un campo de relato libre. Un campo honeypot oculto no debe
   completarse.
2. `form-core.js` sanea los valores y valida nombre (2–80 caracteres), teléfono
   (7–15 dígitos), correo (máximo 120 caracteres) y una de las áreas permitidas.
   La interfaz y el backend realizan validaciones separadas.
3. `main.js` exige `consentApproved`, `consentVersion` y un endpoint configurado.
   Si falta cualquiera, informa que el registro no está disponible y no envía
   el payload.
4. El cliente calcula una firma SHA-256 del intento y conserva en
   `sessionStorage` la clave de idempotencia asociada mientras se resuelve el
   resultado. La clave no autentica a quien envía.
5. `registry.js` envía un POST `text/plain;charset=utf-8` con JSON, sin
   credenciales, sigue redirecciones y cancela la espera tras el timeout
   configurado (12 000 ms por defecto). Solo acepta JSON con `ok: true` e ID
   válido `NMC-` más 32 caracteres hexadecimales.
6. El navegador ofrece un enlace a WhatsApp únicamente después de esa
   confirmación. El texto generado es un saludo genérico; la persona lo revisa
   y decide si lo envía. El ID de registro no se añade al enlace.
7. Ante un resultado incierto, el cliente conserva el intento y reintenta con
   la misma clave en la sesión. Un timeout puede ocurrir después de que Sheets
   haya guardado la fila; el reintento idempotente permite recuperar el mismo
   ID mientras se conserve la clave. Los intentos inciertos no caducan
   automáticamente: si los datos actuales no coinciden con un intento pendiente,
   el formulario bloquea el envío y permite restaurar los datos para reutilizar
   la misma clave. Si la persona no recuerda esos datos, se le indica contactar
   al despacho antes de enviar otra solicitud; no se ofrece descartar la clave
   porque pudo corresponder a una fila ya guardada.

## Contrato cliente-servidor

El payload de referencia incluye `nombre`, `telefono`, `email`, `servicio`,
`consentimiento`, `consentVersion`, `utmSource`, `utmMedium`, `utmCampaign`,
`website` (honeypot) y `claveIdempotencia`. No incluye mensaje libre, documentos
ni datos del caso. La atribución está desactivada en la configuración base; el
backend solo reconoce el tuple fijo `google/cpc/search` y persiste una etiqueta
fija, no los valores UTM arbitrarios.

`Code.gs` rechaza cuerpos mayores de 8 000 caracteres, requiere consentimiento
verdadero y versión coincidente con Script Properties, valida los campos y
áreas, y verifica que el honeypot esté vacío. Bajo un bloqueo del script busca
primero la clave existente; para solicitudes nuevas usa `CacheService` como
límite best-effort de 60 segundos por identidad derivada de correo y teléfono.
Después genera el ID, agrega la fila y ejecuta `SpreadsheetApp.flush()` antes
de confirmar.

La respuesta satisfactoria contiene `ok`, `id` y `fecha`; en una repetición
puede incluir `duplicado: true`. Los rechazos incluyen un `code` como
`VALIDATION`, `DISABLED`, `BUSY` o `RATE_LIMITED`. Los errores internos no se
devuelven como trazas al navegador.

### Esquema esperado por el código

La pestaña `Registro de consultas` debe tener exactamente estos encabezados, en
este orden:

1. `ID`
2. `Fecha de recepción`
3. `Nombre`
4. `Teléfono`
5. `Correo`
6. `Área de consulta`
7. `Estado`
8. `Fecha de seguimiento`
9. `Responsable`
10. `Fuente`
11. `Idempotencia`
12. `Versión de consentimiento`

La discrepancia de orden, cantidad o texto hace fallar la validación del
backend. `setupSheet()` trabaja sobre la pestaña existente y no debe ejecutarse
en producción como prueba. El código local no prueba el esquema de una hoja
real.

## Analítica y atribución

La configuración fuente y el perfil `safe` mantienen GA4 no disponible y el
ID vacío. El perfil `production` incorpora el ID autorizado como disponibilidad
técnica, pero nunca concede consentimiento: `js/analytics.js` solo crea
`dataLayer`, carga la etiqueta y emite eventos si el visitante ha aceptado
explícitamente y esa decisión sigue guardada en `localStorage`. El control
«Preferencias de analítica» permite cambiarla; el rechazo o la revocación
bloquean los eventos. La decisión analítica es independiente del consentimiento
obligatorio del formulario.

Los eventos propios son:

- `page_view`: se emite manualmente una sola vez, después de que la etiqueta
  haya cargado y se compruebe que el consentimiento analítico sigue vigente.
  `page_location` usa la ruta real y conserva solo parámetros admitidos
  (`area` y, con `attribution.enabled`, `utm_source`, `utm_medium`,
  `utm_campaign` y `gclid`); cualquier otro parámetro se descarta.
  `page_referrer` permanece vacío.
- `whatsapp_click`: corresponde a un clic válido en un enlace HTTPS de
  WhatsApp cuyo host es `wa.me`.
- `consulta_enviada`: se emite únicamente tras la confirmación exitosa del
  backend, incluida una recuperación confirmada.

Los eventos no incluyen datos personales, información jurídica ni
identificadores de consulta. La atribución de campaña (`utm_*` y `gclid`) solo
se guarda en `sessionStorage` cuando existe disponibilidad técnica,
`attribution.enabled`, consentimiento analítico vigente y DNT inactivo; al
rechazar o revocar se borra. El payload del registro transmite UTM saneadas
(`utmSource`, `utmMedium`, `utmCampaign`) cuando conforman una atribución válida;
no incluye `gclid`. GCLID solo puede formar parte de la captura analítica cuando
se cumplen esas compuertas; no se envía al registro ni el backend de referencia
la persiste en Sheets. El backend solo persiste la combinación fija
`google/cpc/search` en `Fuente`; por tanto, no hay atribución de clic de Ads
persistida en el backend ni medición server-side de conversiones. Un token
opaco local, guardado junto con la clave idempotente y una marca de sesión,
deduplica la conversión incluso tras recuperación/recarga; también se deduplica
por la referencia `NMC-…` confirmada. Los ajustes de medición mejorada de GA4
deben revisarse por separado antes de publicar. La implementación local no
demuestra que GA4 esté desplegado ni recibiendo datos. Un clic en WhatsApp no
equivale a consulta ni cita; `appointment_confirmed` no está implementado.

La configuración base y el perfil `safe` no habilitan endpoint de registro,
disponibilidad de GA4 ni atribución. Por tanto, un artefacto creado con esos
valores no puede emitir `consulta_enviada` ni medir conversiones desde el sitio.
Con perfil productivo, el evento importado en Google Ads solo podría medirse
después de una confirmación real del backend y consentimiento analítico; esta
implementación no añade una etiqueta directa de Ads. No se verificaron los
ajustes externos de GA4/Ads. Activar el perfil productivo requiere aprobación y
verificación operativa independiente. El builder actual mantiene
`attribution.enabled=false` también en el perfil productivo, por lo que la
captura analítica de UTM/GCLID permanece deshabilitada con ese perfil.

La huella local de idempotencia se calcula solo con los datos normalizados de
la consulta; UTM/GCLID y otros metadatos variables no cambian la clave de un
reintento. Esto permite recuperar un intento incierto aunque cambie la
atribución disponible, sin almacenar los datos personales del formulario en
`sessionStorage`.

## Artefacto público

`scripts/build-public-site.mjs` usa `PUBLIC_FILES` como allowlist; verifica
archivos regulares, rechaza enlaces simbólicos y compara el conjunto final con
la lista exacta. Excluye `documentacion/`, `docs/`, `integracion/`,
`pruebas/`, `scripts/`, workflows y el override local de QA. El constructor
requiere un destino nuevo fuera del repositorio y no sobrescribe destinos
existentes.

La allowlist describe el artefacto creado por el workflow; por sí sola no
demuestra que la configuración remota de Pages esté usando GitHub Actions.
