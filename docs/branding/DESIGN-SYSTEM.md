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
- Workflows reutiliza los selectores de vista y el patrón de listado y ficha.
  Las acciones y el historial se cargan al seleccionar la instancia. El editor
  mantiene los pasos, transiciones y asignaciones junto a la versión que controlan.
- Permisos y la bitácora usan el encabezado y los filtros compartidos. El
  historial de permisos muestra los filtros aplicados. En la bitácora, las
  diferencias se muestran primero y los identificadores se pueden desplegar.
- Organización y Directorio de empleados usan el encabezado, el buscador y
  la ficha adaptable. El árbol mantiene controles de expansión independientes
  de la selección. La búsqueda encuentra unidades en ramas cerradas. La
  ficha de empleado reúne la foto privada, el cargo, la unidad y el acceso a su
  formación. Sus comandos y archivos conservan el alcance de empresa.
- La Guía de implementación prioriza el paso actual. En móvil, un control abre
  la secuencia y enfoca el paso al elegirlo. El progreso de un proyecto muestra
  los estados guardados, distingue lo reportado para revisión y hace visible el
  siguiente paso sugerido. Los registros de la unidad tienen acceso propio.
- Requisitos del cliente distingue el estado del borrador, la última aprobación
  y la comunicación del cambio. El filtro indica que busca en la página actual.
  El acceso a diseño y liberaciones se presenta en la ficha según los permisos y
  abre un panel con el ancho necesario para revisar decisiones y evidencias.
- Formación aplica el patrón de listado y ficha a cursos, asignaciones y
  sesiones. La ficha destaca el plazo de la persona o el horario de la sesión.
  Seguimiento abre la asignación exacta. Los borradores de edición conservan
  su contexto al volver al mismo registro y bloquean cambios de vista o empresa.
- Al adoptar el patrón en otro módulo, revisar el estado vacío, la recuperación
  de errores, los controles de solo lectura y el recorrido por teclado. Usar
  datos sintéticos para capturas de móvil, escritorio y temas claro y oscuro.
