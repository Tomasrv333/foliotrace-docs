---
name: foliotrace-ui
description: Diseñar, implementar o revisar vistas de FolioTrace en apps/web, desde la biblioteca y la administración hasta el visor, el chat y las citas. Aplicar también al cambiar tokens o componentes compartidos.
---

# FolioTrace · Diseño de producto

Leer la petición actual y las restricciones de AGENTS.md. Consultar ../frontend-design/SKILL.md para la crítica visual. Respetar las decisiones explícitas del usuario. La dirección siguiente es una propuesta inicial para validar con capturas.

## Antes de editar

Abrir la ruta real y capturarla con contenido representativo. Escribir una frase sobre la tarea principal. En la biblioteca, una persona debe distinguir dos revisiones del mismo archivo, reconocer su fuente y encontrar la evidencia sin perder su lugar. Probar dos composiciones rápidas y escoger la que facilite esa tarea.

## Dirección visual

Usar una superficie de trabajo clara y continua. Reservar el contraste mayor para nombres, contenido seleccionado y evidencia. El rasgo distintivo es una referencia de margen numerada que conecta la respuesta con el pasaje resaltado. Repetir número, página y versión en ambos extremos. Conservar el foco al volver del visor.

- **Biblioteca.** Alinear nombre, fuente y revisión en columnas. Una fila por archivo con separadores finos. Mostrar el estado cuando aporte información, como una importación fallida. Evitar repetir «Disponible» en todas las filas. Mantener el nombre completo accesible. En móvil, mover metadatos a una segunda línea.
- **Navegación.** Probar un lateral neutro con la sección activa marcada por fondo tenue y peso tipográfico. Agrupar controles según su función. Conservar el nombre del espacio visible. Integrar la búsqueda en la barra de herramientas.
- **Asistente.** Mantener el panel anclado en escritorio y a pantalla completa en móvil. Dar prioridad al texto y a las fuentes. Usar «[1] Política de gastos · v2 · p. 1» como referencia de ejemplo. En H0 identificar la simulación y evitar controles que parezcan operativos. Al implementar la navegación, permitir abrir la cita con teclado.
- **Administración.** Usar filas de ajustes con título, efecto y valor. Explicar las restricciones de lectura junto a la acción afectada.

## Componentes y tokens

Centralizar valores en apps/web/app/style.css. Como punto de partida probar texto de 14–16 px, títulos de 22–26 px, espaciado en múltiplos de 4 px y radios de 6–8 px en controles. Usar cifras tabulares en versiones y fechas. Reservar sombras para capas flotantes. Usar un solo acento de interacción y distinguir estados también con texto o forma. Evitar asignar un fondo pastel diferente a cada formato.

## Revisión antes de entregar

1. Comparar capturas anteriores y nuevas a 390, 1024 y 1440 px. Comprobar texto largo, nombres duplicados, resultados vacíos y solo lectura. Verificar que la versión y la fuente sigan identificables.
2. Recorrer las acciones con Tab, Enter y Escape. Comprobar foco visible, retorno al disparador, zoom al 200 %, contraste WCAG AA y ausencia de desplazamiento horizontal de la página.
3. Ejecutar npm run build y npm test desde apps/web con el servidor actualizado según README.md. Ampliar smoke.mjs si cambia una interacción. Revisar las capturas además de las aserciones.
4. Entregar la vista previa, justificar las decisiones con la tarea principal e indicar qué interacciones siguen simuladas.
