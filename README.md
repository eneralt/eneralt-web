# eneralt.mx

Sitio de **Eneralt** publicado en Cloudflare (Worker `eneralt`), con el catálogo de productos sincronizado automáticamente desde Mercado Libre.

## Cómo funciona
- `public/` — el sitio (HTML, imágenes, `_headers`). Todo cambio que se sube a la rama `main` se publica solo en Cloudflare.
- `src/index.js` — el Worker. Cada 10 minutos lee tus publicaciones activas de Mercado Libre y actualiza `/products.json`, que las páginas ya consultan cada 5 minutos.
- `src/catalogo-base.json` — categoría (gas LP, gas natural, eléctricos…) y descripción de los productos originales. Los productos nuevos se clasifican solos por su título; si alguno cae en la categoría equivocada, se corrige aquí.
- `public/products.json` — respaldo: se muestra solo si todavía no hay conexión con Mercado Libre.

## Configuración (una sola vez)
1. En Cloudflare → Workers & Pages → `eneralt` → Settings → Variables and Secrets, agregar como **Secret**:
   - `ML_CLIENT_ID` — App ID de tu app de Mercado Libre
   - `ML_CLIENT_SECRET` — Secret Key de tu app de Mercado Libre
   - `SETUP_KEY` — una clave larga inventada por ti (protege las ligas de administración)
2. En tu app de Mercado Libre (developers.mercadolibre.com.mx), Redirect URI: `https://eneralt.mx/ml/callback`
3. Abrir `https://eneralt.mx/ml/conectar?key=TU_SETUP_KEY` y autorizar con tu cuenta de Mercado Libre.

## Ligas útiles
- Estado: `https://eneralt.mx/ml/estado?key=TU_SETUP_KEY`
- Actualizar ya: `https://eneralt.mx/ml/actualizar?key=TU_SETUP_KEY`

## Cambios a la página
No subir cambios directo en Cloudflare → Deployments: reemplazaría el Worker sin la sincronización. Subir los archivos a `public/` en GitHub; Cloudflare publica solo.
