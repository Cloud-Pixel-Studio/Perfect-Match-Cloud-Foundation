# Ejecución de actividades de auditoría

Desde **Execution**, el auditor asignado registra una actividad como
completada o no realizada. El formulario pide las observaciones o el motivo.
Se puede vincular una revisión documental liberada y con archivo limpio de la
misma unidad. La ficha muestra el estado, quien lo registró, la fecha y la
revisión usada como evidencia.

El comando conserva el plan aprobado. Cada corrección añade una entrada
versionada. **View result history** muestra las anteriores. Si se interrumpe
la respuesta, **Retry same result** verifica la misma operación y recupera
el recibo. Si otro envío modificó el resultado o el soporte, actualizar la
ficha permite contrastar el último registro antes de enviar la corrección.

## Acceso y recuperación

- El resultado requiere una auditoría en curso con confirmación de inicio,
  una actividad activa y el auditor asignado. La lectura de resultados
  y evidencias exige lectura explícita de auditorías y documentos de la unidad.
  La escritura exige además ejecución de auditorías.
- PostgreSQL verifica la asignación, las versiones y el alcance del documento.
  El código, la revisión y la huella quedan fijados en el resultado. La
  bitácora conserva autor, fecha, referencias y huella de las observaciones.
- Un bloqueo por actividad serializa guardados concurrentes. La misma
  operación y el mismo contenido devuelven el registro existente. La API
  guarda el resultado y su evento de bitácora en una transacción.
- La migración 0080 agrega una tabla con RLS forzada y una clave compuesta
  hacia la agenda. Su reversión se detiene si hay resultados persistidos.

Una actividad completada puede originar un [hallazgo con criterio y evidencia](INTERNAL_AUDIT_FINDINGS.md).
Quedan pendientes los vínculos a NCR/CAPA, el informe y el cierre.

## Capturas sintéticas

- [Actividad ejecutada en escritorio claro](assets/audit-execution/desktop-light.png)
- [Resultado y evidencia en móvil oscuro de 320 px](assets/audit-execution/mobile-dark.png)
