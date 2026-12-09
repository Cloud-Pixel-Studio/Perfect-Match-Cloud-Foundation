# Confirmación de preparación de auditorías internas

Una vez programada la auditoría, el revisor que registró la evaluación vigente
de independencia puede entrar en **Readiness** y usar **Confirm plan readiness**.
El revisor necesita acceso explícito de lectura y revisión de auditorías y
lectura de documentos en la unidad. Otro revisor independiente puede registrar
una nueva evaluación si cambia la persona responsable.

La ficha muestra quién confirmó, la fecha y la versión revisada. La auditoría
sigue programada hasta que el líder [registre su inicio](INTERNAL_AUDIT_START.md).

## Validaciones

- El alcance, los criterios y la agenda deben tener registros activos. El
  auditor líder debe participar en el equipo y todos los integrantes asignados
  deben mantener su membresía activa.
- Un programa vinculado debe estar aprobado o activo. Se admite un plan sin
  programa vinculado.
- La evaluación de independencia debe corresponder a la versión exacta del
  plan y estar vigente. La confirmación exige al mismo revisor independiente.
- Cada auditor necesita responsabilidades de lectura y ejecución en la unidad
  y una evaluación de competencia válida hasta el final previsto, respaldada
  por una revisión documental activa con análisis limpio. Se revalida cada
  soporte y la membresía de quien evaluó la competencia.
- La confirmación se registra una vez por combinación de versiones de plan,
  independencia y competencia. Al cambiar cualquiera de ellas se conserva
  la confirmación anterior en el historial.

## Datos y recuperación

El endpoint GET ofrece la confirmación más reciente y, si el actor tiene las
responsabilidades requeridas, los bloqueos y versiones evaluadas. La misma
función SQL con permisos del invocador comprueba la instantánea al insertar.
RLS forzada y una clave foránea compuesta protegen el alcance por empresa y
unidad. La escritura bloquea el plan y se coordina con sus editores y con los
cambios en las evaluaciones. PostgreSQL deriva la identidad y la fecha.
La API guarda el recibo y el evento de bitácora en una transacción protegida
por sesión y CSRF.

Los cambios de acceso o soporte posteriores se reflejan en la verificación
actual sin reescribir el recibo. El comando de inicio comprueba en su propia
transacción el plan, las evaluaciones y la autoridad del líder. La migración
0078 agrega una tabla y dos funciones. Su reversión se bloquea si hay
confirmaciones. Antes de aplicarla a otro entorno debe comprobarse la
restauración de su respaldo.

Tras iniciar se pueden [registrar resultados y evidencia por actividad](INTERNAL_AUDIT_EXECUTION.md).
Quedan pendientes los hallazgos, la relación con NCR/CAPA, el informe y el cierre.

## Evidencia visual

Capturas de la ficha con datos sintéticos y respuestas de API interceptadas.
La comprobación de sesión, CSRF y almacenamiento se ejecuta por separado con
FastAPI y PostgreSQL.

- [Escritorio claro a 1280 px](assets/audit-readiness/desktop-light.png)
- [Móvil oscuro a 320 px](assets/audit-readiness/mobile-dark.png)
