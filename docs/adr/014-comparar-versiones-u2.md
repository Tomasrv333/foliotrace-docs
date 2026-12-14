# ADR 014 · Comparar revisiones de un documento (U2)

Estado: aceptado · 14 de diciembre de 2026. Ítem U2 de la página «Roadmap después del MVP» de Notion: diferencias de texto entre dos versiones de un documento, con salto a la región en cada una.

## Contexto

Cada revisión de un documento es inmutable: sus bytes, su vista fija y sus fragmentos (texto, página, región y anclas del formato) no cambian una vez publicada. La Biblioteca mostraba cuántas revisiones tenía un documento, pero no qué cambió entre ellas. Las citas (H4) ya resuelven un fragmento de cualquier versión, activa o no, con su región marcada.

## Decisiones

1. **Sin migración ni trabajo del worker.** La comparación se calcula al pedirla desde los fragmentos guardados de las dos revisiones, en orden de lectura (página, bloque y, para semillas sin bloque, posición). Como las versiones no cambian, la misma pareja siempre da el mismo resultado; no hay nada que invalidar.
2. **Diferencia en dos niveles (Core `Compare`).** Primero Myers sobre fragmentos completos con el texto normalizado (espacios colapsados): los fragmentos iguales anclan el resultado y un documento largo con pocos cambios cuesta poco. Entre anclas, Myers palabra por palabra, que es mínimo dentro de ese tramo. Un texto repartido en fragmentos de otra forma sigue siendo igual palabra a palabra.
3. **Límites explícitos.** Más de 1 500 fragmentos distintos, más de 2 000 ediciones de palabras o más de 60 000 palabras en un tramo pasan a reemplazo completo de ese tramo (`coarse: true`). Se listan hasta 400 cambios (`truncated: true`). El banco unitario compara 5 000 párrafos con un cambio en menos de 2 s.
4. **Cambios con su región.** Cada cambio trae contexto (6 palabras a cada lado), tramos `equal`, `delete` e `insert`, y por cada versión las citas (contrato de cita, con página, región y anclas como hoja y rango) de los fragmentos que tocan. Si un lado no tiene palabras (añadido o eliminado puro), trae el fragmento vecino con `exact: false` para saltar a donde estaría. Dos cambios cercanos en fragmentos distintos son cambios separados, para que cada uno lleve a su propia región.
5. **Ruta y permisos.** `GET /documents/{document}/compare?from=&to=` con `documents.read`, dentro de `Db.Space` (RLS) y nombrando el espacio en el SQL. Documento en la papelera o de otro espacio: 404. Revisión que no está lista: 409 `version_not_ready`. Misma revisión o faltante: 422. Figura en contracts/openapi.json (esquema `VersionComparison`) y en la matriz de H1.
6. **Interfaz.** La fila de un documento con dos o más revisiones gana «Comparar revisiones», que abre `/comparar?documento=…&de=…&a=…`. Por omisión compara la revisión activa con la anterior; se eligen otras o se intercambian. Cada cambio muestra el texto borrado tachado y el añadido resaltado (también con forma, no solo color) y botones «v1 · p. 1» / «v2 · p. 1» que abren la región en la vista de su formato, con el foco de vuelta al botón al cerrar.

## Pruebas

- Unitarias (`CompareTests`, 12): idénticos con otro espaciado, cambio de palabra con su fragmento en cada versión, añadidos y eliminados con su ancla, texto repartido distinto, cambios lejanos o en fragmentos distintos separados, versiones vacías, mínimo dentro de un fragmento frente a una LCS de referencia y válido al partirlo, en 300 casos aleatorios, truncado, reemplazo completo y documento largo rápido.
- `apps/api/e2e/u2.mjs` (8): v1 y v2 de la política de gastos (10 → 15 días y marca de revisión en las dos páginas), saltos que abren `/citations` en cada versión, sentido inverso, validaciones (misma, faltante, ajena, pendiente), bytes distintos con el mismo texto, aislamiento entre espacios y papelera.
- `apps/api/e2e/h1.mjs`: la ruta en la matriz RBAC × 5 perfiles.
- `apps/web/smoke.mjs`: el lector abre la comparación desde la Biblioteca, ve 10 → 15, abre la región en v2, vuelve con el foco al botón, intercambia revisiones y no hay desbordamiento a 390 px.

## Límites

- Compara texto extraído, no apariencia: un cambio solo de formato, imagen o posición no aparece.
- Un párrafo movido se ve como eliminado en un lugar y añadido en otro.
- No hay vista lado a lado del PDF con los cambios pintados sobre la página; el salto abre la región citable de cada versión.
