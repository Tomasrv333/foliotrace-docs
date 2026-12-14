# Proyección de costo (precios del 2026-12-13)

Medido: RAM, almacenamiento, tiempos y tokens de `scale.json`. Supuesto: precios de lista (`precios.json`), RAM de API + web + sistema (350 + 250 + 700 MiB), margen de RAM del 85 % y 14 copias diarias completas en R2.

| Medida | Valor |
| --- | --- |
| RAM pico de db + embeddings + worker | 1841 MiB |
| RAM pico con 10 veces los fragmentos | 6297 MiB |
| RAM del generador local (Qwen3 1.7B) | 4321 MiB |
| Base de datos con HNSW / objetos | 0.811 GB (HNSW 0.312 GB) / 0.448 GB |
| Base de datos con 10 veces los fragmentos | 8.509 GB |
| Ingesta completa | 2.48 h |
| Tokens por pregunta (entrada / salida) | 464.07 / 66.77 (local llm usage (Qwen3 tokenizer)) |

## Costo unitario

- Por 100 documentos: 0.162 GB de base, 0.09 GB de objetos, 29.8 min de ingesta.
- Por 1 000 preguntas con generación por API: gemini-2.5-flash-lite USD 0.0731, gemini-3.1-flash-lite USD 0.2162, gemini-3.8-flash-2027 USD 1.1969.

## Escenario de la spec (500 PDF, 2 000 preguntas/mes)

Necesita 3.07 GB de RAM (7.29 GB con generador local), 7.8 GB de disco y 10.5 GB de copias en R2 (USD 0.01 (≈ 0 COP) al mes; USD 0.01 (≈ 0 COP) con la tarifa 2027 de cuentas nuevas). Generación Flash-Lite: USD 0.15 (≈ 1 000 COP) al mes.

| Servidor | Precio | Disponible hoy | Total con generación por API | Total con generación local |
| --- | --- | --- | --- | --- |
| Hetzner CX33 (4 vCPU, 8 GB, 80 GB NVMe, Alemania/Finlandia) | USD 9.70 (≈ 34 000 COP) | no (agotado) | USD 9.86 (≈ 35 000 COP) | no cabe |
| Hetzner CX43 (8 vCPU, 16 GB, 160 GB NVMe) | USD 17.78 (≈ 62 000 COP) | no (agotado) | USD 17.94 (≈ 63 000 COP) | USD 17.79 (≈ 62 000 COP) |
| Hetzner CPX32 (4 vCPU, 8 GB, 160 GB, Helsinki) | USD 32.88 (≈ 115 000 COP) | no (agotado) | USD 33.04 (≈ 116 000 COP) | no cabe |
| DigitalOcean Basic (4 vCPU, 8 GB) | USD 48.00 (≈ 168 000 COP) | sí | USD 48.16 (≈ 169 000 COP) | no cabe |
| DigitalOcean Basic (8 vCPU, 16 GB) | USD 96.00 (≈ 337 000 COP) | sí | USD 96.16 (≈ 337 000 COP) | USD 96.01 (≈ 337 000 COP) |

## Prueba de carga D6 (5 000 PDF, 20 000 preguntas/mes)

Necesita 7.42 GB de RAM (11.64 GB con generador local), 19.5 GB de disco y 107.9 GB de copias en R2 (USD 1.47 (≈ 5 000 COP) al mes; USD 1.81 (≈ 6 000 COP) con la tarifa 2027 de cuentas nuevas). Generación Flash-Lite: USD 1.46 (≈ 5 000 COP) al mes.

| Servidor | Precio | Disponible hoy | Total con generación por API | Total con generación local |
| --- | --- | --- | --- | --- |
| Hetzner CX33 (4 vCPU, 8 GB, 80 GB NVMe, Alemania/Finlandia) | USD 9.70 (≈ 34 000 COP) | no (agotado) | no cabe | no cabe |
| Hetzner CX43 (8 vCPU, 16 GB, 160 GB NVMe) | USD 17.78 (≈ 62 000 COP) | no (agotado) | USD 20.71 (≈ 73 000 COP) | USD 19.25 (≈ 68 000 COP) |
| Hetzner CPX32 (4 vCPU, 8 GB, 160 GB, Helsinki) | USD 32.88 (≈ 115 000 COP) | no (agotado) | no cabe | no cabe |
| DigitalOcean Basic (4 vCPU, 8 GB) | USD 48.00 (≈ 168 000 COP) | sí | no cabe | no cabe |
| DigitalOcean Basic (8 vCPU, 16 GB) | USD 96.00 (≈ 337 000 COP) | sí | USD 98.93 (≈ 347 000 COP) | USD 97.47 (≈ 342 000 COP) |

Opciones no modeladas con estas medidas (estimación de la página de D5): B. Azure gestionado (Container Apps + PostgreSQL Flexible + Blob): USD 120 a 180; C. VPS pequeño + Neon + R2: USD 25 a 40.
