# ADR 016: rotación de la clave que sella las credenciales de las fuentes (F3)

Estado: aceptada (2026-12-14). Amplía la decisión 4 del ADR 006.

## Contexto

Los tokens de Google Drive se sellan con AES-256-GCM con `Folio__Sources__Key` y la conexión como dato asociado. Hasta ahora rotar la clave obligaba a volver a autorizar todas las fuentes, así que en la práctica nunca se rotaría, ni siquiera tras una filtración de deploy/.env. `source_credential.key_id` ya guardaba el identificador de la clave.

## Decisión

1. **Anillo de claves.** `Folio__Sources__Key` es la primaria y la única que sella. `Folio__Sources__PreviousKeys` (base64 separadas por comas) solo abren. El identificador de una clave son los 12 primeros caracteres hexadecimales de su SHA-256 (el mismo que ya se guardaba), así que las credenciales existentes siguen abriendo sin migración. Una configuración inválida impide arrancar.
2. **Apertura por key_id.** Cada lectura abre con la clave que la fila nombra; nunca se prueban claves a ciegas. Una clave ausente equivale a credencial no autorizada para la importación, y desconectar borra la credencial aunque no pueda revocarla en Google.
3. **Resellado en segundo plano.** Un servicio de la API recorre los espacios (con RLS, `FOR UPDATE SKIP LOCKED`) y resella con la primaria lo sellado con una anterior, auditando `source.credential_resealed` con los identificadores, nunca las claves. Lo sellado con una clave ausente se cuenta como ilegible y no se toca, para que reponer la clave lo recupere. Cada renovación de token también resella con la primaria y actualiza `key_id`.
4. **Operación.** `sources-keys` informa credenciales por clave y si las anteriores ya se pueden retirar; `sources-reseal` resella a demanda; `deploy/folio rotate-sources-key` hace la rotación completa. Sin migración nueva: el esquema de 006 basta.

## Consecuencias

- Una filtración de la clave se corrige sin pedir nada a las personas; si también se filtró la base, además hay que revocar y reautorizar.
- Los respaldos anteriores a una rotación necesitan la clave de entonces como anterior al restaurar: el runbook pide conservar las claves retiradas mientras existan esos respaldos.
- Con varias instancias de API, todas deben recibir la clave nueva antes de que alguna selle con ella; hoy la distribución tiene una sola instancia.

## Pruebas

- Unitarias (`SourceKeyTests`): las anteriores abren y solo la primaria sella, el resellado conserva el vínculo con la conexión, validación de la configuración.
- `node apps/api/e2e/f3.mjs`: sellado con A, resellado a B con A como anterior (auditado, la API sin B ya no abre), clave ausente informada y sin tocar, vuelta a A sin reautorizar y desconexión con revocación.
