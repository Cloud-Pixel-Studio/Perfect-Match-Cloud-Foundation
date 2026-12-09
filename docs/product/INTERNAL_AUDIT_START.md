# Inicio de auditoría interna

El auditor líder abre **Readiness**, comprueba la confirmación vigente y elige
**Start audit**. Necesita lectura y ejecución de auditorías y lectura explícita
de documentos en esa unidad. El revisor sigue confirmando la preparación bajo su
propia responsabilidad. El auditor líder puede iniciar sin permiso de revisión.

La ficha registra la fecha real, el auditor líder y la confirmación usada. El
estado pasa a **In progress**, la versión avanza y el plan queda bloqueado.
La bitácora registra el inicio y su autor con la referencia del comprobante.
Si se pierde la respuesta, **Refresh audit** recupera el estado guardado.

## Controles

- El comando con sesión y CSRF vincula empresa, unidad, versión esperada y
  comprobante. PostgreSQL exige la misma versión del plan y las evaluaciones
  vigentes de independencia y competencia.
- La función de acceso devuelve un booleano al auditor líder de esa auditoría.
  Revalida los permisos vigentes de la persona que confirmó y los del equipo.
  La proyección privada conserva las políticas, privilegios y acceso limitado
  al propietario; refleja cuatro responsabilidades ya existentes.
- Se revalidan el programa, la membresía de las personas y la vigencia del
  soporte documental de cada auditor. El horario del plan se conserva para
  comparar las fechas programadas con la fecha real.
- La actualización condicional y su validación en PostgreSQL fijan un solo
  inicio. La API registra el inicio y el evento de bitácora en la misma
  transacción. El equipo, la agenda, el alcance y los criterios heredan
  la restricción para planes cerrados.
- La migración 0079 agrega la referencia de confirmación y actualiza la
  proyección privada. Puede revertirse sin inicios registrados y bloquea
  esa reversión cuando existe un inicio. Se ensayó sobre datos sintéticos
  con restauración de la revisión 0078.

El siguiente paso es [registrar la ejecución de cada actividad](INTERNAL_AUDIT_EXECUTION.md).
Quedan pendientes los hallazgos, el vínculo con NCR/CAPA, el informe y el cierre.

## Capturas

El recorrido usa datos sintéticos y respuestas de API interceptadas. Las
regresiones PostgreSQL verifican por separado el comando con sesión y CSRF.

- [Antes de iniciar en escritorio claro a 1280 px](assets/audit-start/desktop-light.png)
- [Confirmación usada en móvil oscuro a 320 px](assets/audit-start/mobile-dark.png)
