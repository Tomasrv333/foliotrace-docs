# FolioTrace

[Plan en Notion](https://app.notion.com/p/4351513202758147ad2fdc9986e07a87). Seguir H0, H0.1, H1 a H5. Registrar decisiones y pruebas en cada entrega. Mantener ejemplos ficticios y secretos fuera de Git.
Core define puertos y casos de uso sin infraestructura. Host conecta adaptadores. Mantener los contratos en contracts y las migraciones numeradas en infra. No editar una migración aplicada.
Seguir el arranque del README y ejecutar python evals/corpus.py, python infra/verify.py y en apps/web npm run build, npm audit y npm test con el servidor activo. Comprobar docker compose ps. Para H0.1 ejecutar los tests del worker, folio.demo y node evals/viewer.mjs out según el README; la demo debe terminar con passed true. Para H1 y H2.1 ejecutar dotnet run --project apps/api/Tests, node apps/api/e2e/h1.mjs y node apps/api/e2e/h2.mjs (con el worker de Compose activo) antes de npm test. Para H2.2 ejecutar además python evals/formatos.py, folio.matrix y folio.diagrams en el worker (passed true) y node apps/api/e2e/h22.mjs. Toda ruta de espacio declara un permiso con Require y figura en contracts/openapi.json; la prueba H1 falla si la matriz y el contrato difieren. Las consultas de espacio pasan por Db.Space (RLS).

## Diseño de FolioTrace

Al diseñar o revisar interfaces de apps/web, leer [.agents/skills/foliotrace-ui/SKILL.md](.agents/skills/foliotrace-ui/SKILL.md) y [.agents/skills/frontend-design/SKILL.md](.agents/skills/frontend-design/SKILL.md). La primera concreta los criterios del producto y la segunda aporta el método de crítica visual. Comparar capturas reales antes y después. Distinguir las propuestas de los cambios ya implementados.
