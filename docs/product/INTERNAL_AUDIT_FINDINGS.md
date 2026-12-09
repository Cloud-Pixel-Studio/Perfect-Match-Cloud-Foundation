# Hallazgos de auditoría interna

En **Execution**, abre **Findings** en una actividad completada. El auditor
asignado elige un criterio, clasifica el hallazgo y registra lo observado.
El criterio puede aplicar a toda la auditoría o al mismo alcance de la
actividad. La ficha conserva el título y referencia del criterio, la versión
del resultado, el autor y la fecha.

Se pueden registrar conformidades, no conformidades, observaciones y
oportunidades de mejora. Cada hallazgo conserva el resultado original con el
enlace a la revisión documental registrada como evidencia de la actividad.
Si se corrige la actividad, el hallazgo anterior conserva su origen y aparece
marcado como asociado a un resultado anterior.

El autor puede retirar un hallazgo con un motivo y crear otro para corregirlo.
La consulta conserva el contenido retirado y su motivo. Un reintento con los
mismos datos recupera la operación original.

## Acceso, integridad y recuperación

- Consultar exige lectura de auditorías y documentos de la unidad. Registrar y
  retirar exige además permiso de ejecución y ser el auditor asignado.
- PostgreSQL exige una auditoría en curso, fecha de inicio verificada, la
  actividad activa y el resultado completado vigente para un nuevo hallazgo.
  Usa el mismo bloqueo que la corrección de resultados, claves compuestas y
  RLS forzada.
- La bitácora registra autor, criterio, resultado y huellas del contenido.
  La retirada conserva el registro original y añade su propio evento.
  La API guarda cada decisión y su evento en la misma transacción.
- La migración 0081 añade la tabla de hallazgos y sus referencias.
  Bloquea la reversión cuando hay hallazgos.

Un hallazgo de tipo no conformidad puede originar una NCR desde el mismo panel.
La ficha de la NCR permite continuar hacia CAPA. Véase la
[guía de no conformidades originadas en auditoría](INTERNAL_AUDIT_NCR.md).
El [informe y cierre](INTERNAL_AUDIT_REPORT.md) conserva las referencias del
hallazgo y su resultado en la versión enviada a revisión.

## Capturas sintéticas

- [Hallazgo y origen en escritorio claro](assets/audit-findings/desktop-light.png)
- [Hallazgo y criterio en móvil oscuro de 320 px](assets/audit-findings/mobile-dark.png)
