# Design system

## Capas

1. Foundation: tokens, tipografía, foco, motion y temas.
2. Primitives: Button, Field, Badge, Panel, Dialog y FeedbackState.
3. Patterns: FilterBar, Register/Detail, DataTable responsive, KPI y timeline.
4. Product: documentos, evidencia, auditoría y trazabilidad.

`ModalDialog` es el primitive modal actual: usa el elemento nativo `dialog`,
`showModal`, cierre con Escape, retorno de foco del navegador, backdrop y
contenido etiquetado. Audit trail implementa el patrón de filtros, métricas,
registro expandible y diferencias campo a campo sin renderizar HTML de payloads.

No se añade otra librería completa. React/Next, Lucide y CSS tokens cubren el
alcance actual. Los componentes deben exponer nombre/estado semántico, foco
visible, teclado y reduced motion. En móvil, registro y detalle son pasos; no una
versión de escritorio encogida.

La navegación visible se deriva de tenant + rol de membresía + familias de
capacidades QMS activas. Unidad, estado y tarea siguen siendo la siguiente capa
de personalización. Esto mejora presentación, pero el servidor conserva toda
autoridad de acceso.

## Patrón de trabajo compartido

- Procesos, Auditorías internas, Controles y evidencias, Formación y Control de
  empresa usan `WorkspaceHeader` para el título, la acción principal y el
  contexto que corresponde a cada pantalla.
- Procesos y Auditorías internas reutilizan el buscador, la fila seleccionable
  y el retorno al registro de `workspace-register.tsx`. Hasta 800 px alternan
  listado y ficha. El foco vuelve a la fila seleccionada o a la acción de
  creación, según cómo se abrió la ficha.
- La ficha conserva el borrador al volver al mismo registro. Cambiar de unidad
  limpia la selección. La organización y la unidad permanecen diferenciadas.
  Cada ficha enfatiza datos del módulo, como responsable y sedes en Procesos,
  o fechas y responsable en Auditorías.
- Auditorías y Formación comparten la presentación de los selectores de vista.
  La navegación de Formación se distingue visualmente de **Add course**.
  La autoridad de edición y revisión sigue definida por las responsabilidades.
- Al adoptar el patrón en otro módulo, revisar el estado vacío, la recuperación
  de errores, los controles de solo lectura y el recorrido por teclado. Usar
  datos sintéticos para capturas de móvil, escritorio y temas claro y oscuro.
