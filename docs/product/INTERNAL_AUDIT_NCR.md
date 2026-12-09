# No conformidades originadas en auditoría

En **Auditorías internas → Execution → Findings**, una actividad completada
puede tener varios hallazgos. Un hallazgo vigente clasificado como
**Nonconformity** permite crear un borrador de no conformidad (NCR).

1. El auditor registra el hallazgo con su criterio, resultado y observaciones.
2. El responsable de calidad abre **Create NCR draft**. Si el alcance de la
   actividad fija un proceso, el formulario muestra ese proceso. En un alcance
   general, el responsable elige un proceso activo de la misma unidad.
3. Completa el código, severidad, título y resumen para el equipo que atenderá
   el caso. Las observaciones de auditoría permanecen en el hallazgo.
4. Tras guardar, **Open NCR** abre el registro exacto, aunque esté fuera de la
   página actual del listado. En la ficha se puede asignar responsable y continuar
   con el flujo habitual de apertura, contención, revisión y cierre. **Corrective
   actions** conserva el vínculo de cada CAPA con la no conformidad que la originó.
5. **Audit origin** muestra el título del hallazgo, el criterio y la versión del
   resultado con permisos de lectura en ambos módulos. Una retirada posterior
   queda visible en el origen. La NCR y sus decisiones conservan su historial.
   Puede abrirse una NCR al revisar el informe o tras cerrar la auditoría.
   [Informe y cierre](INTERNAL_AUDIT_REPORT.md)

La creación requiere lectura de auditorías, documentos y NCR, gestión de NCR y
lectura del proceso en la unidad. El rol de auditor conserva sus atribuciones de
registro y lectura. El enlace se registra con una restricción por hallazgo y otra
por NCR. El borrador, el enlace y las dos entradas de bitácora se guardan en una
transacción. Un reenvío exacto recupera el caso, incluso cuando ya se editó. Un
reenvío con datos distintos requiere revisar el caso existente.

La migración 0082 añade una relación con claves foráneas de empresa y unidad,
seguridad por fila forzada y permisos de lectura e inserción para la API. Requiere
un respaldo restaurable antes de aplicar en un entorno con datos. La reversión
se admite con la tabla vacía y se bloquea cuando ya existe un enlace.

## Capturas con datos sintéticos

- [Formulario de registro en escritorio claro](assets/audit-finding-ncr/desktop-light.png)
- [Origen del caso en móvil oscuro de 320 px](assets/audit-finding-ncr/mobile-dark.png)

Chromium usa respuestas interceptadas para validar el formulario, el reintento
tras perder la respuesta, la navegación al caso y su presentación. Las pruebas
con FastAPI y PostgreSQL verifican aparte sesión, CSRF, permisos, aislamiento,
concurrencia, bitácora, reversión y continuidad hacia CAPA.
