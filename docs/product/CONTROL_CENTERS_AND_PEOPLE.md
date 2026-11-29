# Paneles de control y Personas

## Referencia funcional

Se revisaron los modelos de persona y formación, los permisos y la navegación de `pm_qms_people` en el QMS propio de Odoo. La persona tiene un vínculo opcional a una cuenta, roles, contadores de formación vencida, cualificaciones próximas a vencer y acuses pendientes. Formación distingue el catálogo de cursos, las sesiones y los registros individuales. El plan del SaaS conserva esas distinciones y presenta el seguimiento desde la ficha de cada empleado.

## Áreas de trabajo

| Área | Quién accede | Alcance |
| --- | --- | --- |
| Mi perfil | Cada usuario autenticado | Identidad de su propia cuenta, empresa seleccionada, rol y preferencia de tema del navegador. |
| Control de empresa | Propietario o administrador de la empresa | Sedes y departamentos, asignaciones, permisos, puesta en marcha del QMS y bitácora. En iteraciones siguientes se incorporan marca, idioma, zona horaria, plantillas y avisos. |
| Personas y formación | Propietarios y administradores de la empresa activa. Evaluaciones y evidencia de acuses con permiso de lectura documental de la unidad. Delegación por unidad pendiente. | Empleados, foto privada, catálogo de cursos, asignaciones, sesiones, asistencia, finalización, evaluación con evidencia, seguimiento de vencimientos y acuses documentados. |
| Operación de plataforma | Personal interno con identidad y permisos de plataforma | Alta, suspensión y reactivación de empresas, planes, seats, addons ISO, facturas, soporte, salud, despliegues, restauraciones y bitácora de plataforma. |

La ficha laboral y la cuenta de acceso tienen ciclos de vida independientes. Una persona puede figurar en el directorio y recibir formación sin consumir un seat. La vinculación a una cuenta, la invitación y los permisos de QMS son decisiones separadas. Las capacidades de administración de un cliente aplican a su empresa. El acceso de plataforma se gobierna con identidad, permisos y bitácora propios. Las pantallas de operación trabajan con metadatos comerciales y de servicio.

## Personalización

- Empresa puede definir el nombre visible, logo, combinación cromática, idioma, zona horaria, sedes, departamentos, responsables y plantillas. Los presets cromáticos mantienen el contraste definido por el sistema visual.
- Usuario puede elegir su tema personal y consultar su identidad y responsabilidades. La configuración del proveedor de identidad, aislamiento de datos, auditoría y seguridad se administra en la plataforma.
- Foto laboral requiere permisos por unidad y una política de autoservicio. Antes de persistirla se implementará validación de formato y dimensiones, recodificación sin metadatos, escaneo, almacenamiento privado, autorización individual en la lectura y seguimiento de cambios.

## Entrega actual

- **Mi perfil** y **Control de empresa** se integran en el SaaS autenticado. Control de empresa abre las pantallas operativas existentes según la autoridad de la sesión.
- **Directorio de trabajadores** está disponible en Control de empresa para propietarios y administradores. Guarda nombre, cargo y unidad organizativa. La ficha es independiente de la cuenta de inicio de sesión y del seat. Permite buscar, editar, archivar y restaurar, con aislamiento de la empresa en PostgreSQL y registro de quién hizo cada cambio. La bitácora identifica los campos modificados sin copiar nombres ni cargos.
- `/design-studio/control-centers` ofrece datos sintéticos y permite ensayar la alta, edición, foto, archivo, restauración y cursos. También permite explorar personalización de empresa y el panel interno. Activar con `PMQMS_CONTROL_PREVIEW=1` en el proceso web de revisión. La ruta devuelve 404 de forma predeterminada. Los cambios de la vista previa se mantienen en memoria y se reinician al recargar.
- La ficha autenticada permite a propietarios y administradores cargar, reemplazar y retirar un retrato privado. Permite JPG y PNG de hasta 2 MB, con ambos lados entre 64 y 4096 píxeles. Tras el análisis de seguridad se guarda una copia JPEG optimizada, de hasta 640 píxeles en el lado mayor y sin los metadatos de origen. El archivo permanece accesible para esos responsables si se archiva la ficha. Para cambiarlo o retirarlo se restaura primero la ficha. La bitácora registra quién hizo el cambio y cuándo.
- **Control de empresa → Employee training** permite agregar, buscar, editar, archivar y restaurar cursos. Se asigna un curso activo a un empleado activo, con fecha límite opcional. Cada asignación conserva el código y el título con los que se creó. Desde la ficha, **View training** abre las asignaciones de esa persona.
- Las asignaciones abiertas permiten registrar una fecha de finalización o cancelar. La bitácora conserva actor, fecha y cambios de estado. Se mantiene el historial al volver a asignar un curso ya finalizado o cancelado. Archivar un curso impide asignarlo de nuevo y permite cerrar las asignaciones abiertas.
- **Sessions** permite programar un curso activo con inicio y fin en UTC y ubicación opcional. La inscripción selecciona a un empleado activo que ya tiene una asignación abierta del mismo curso. Una sesión admite una inscripción por empleado.
- El registro de asistencia distingue presente, ausente y excusado. Puede corregirse antes del cierre. La sesión se cierra después de la hora de fin, tras registrar la asistencia de todos los inscritos. Antes de marcar asistencia se puede reprogramar o cancelar, conservando la lista. Las sesiones cerradas conservan la asistencia y su bitácora. La finalización individual sigue a cargo de un administrador en **Assignments**.
- Una asignación completada ofrece **Competence history**. Cada evaluación registra método, hallazgos, fecha, resultado, evaluador y vencimiento opcional para resultados competentes. La evaluación exige una revisión PDF limpia y vigente de la unidad del empleado. Conserva la revisión exacta y su huella, aunque el documento se reemplace. Una reevaluación añade un registro al historial.
- La lectura de evaluaciones requiere acceso a los documentos de la unidad en que se registraron. La evidencia se descarga a través de Document control con sus permisos y verificación habituales.
- **Follow-up** muestra fechas vencidas, las que vencen hoy y las próximas. El intervalo inicial es de 30 días y se puede ajustar entre las opciones de 7, 15, 30, 60 y 90 días. Las fechas usan UTC. Para competencias se toma la última evaluación por fecha de evaluación, empleado y curso en la unidad actual, incluso si hubo una nueva asignación. La pestaña también lista los acuses pendientes de asignaciones abiertas.
- **Acknowledgment** registra la fecha en que el empleado acusó recibo y al administrador que asentó el acuse. Exige una revisión PDF liberada en la unidad del empleado y conserva su huella. Los administradores de la empresa pueden consultar que existe el acuse. La revisión PDF conserva el control de acceso documental de su unidad.
- Siguientes entregas de Personas: acuse por el propio empleado, avisos fuera del panel y delegación por unidad.

## Retratos de ejemplo

La ficha destaca el retrato circular junto al nombre, cargo y departamento. Al seleccionar la foto se abre un diálogo ampliado con navegación por teclado. En la vista de diseño, la foto es obligatoria al guardar y se valida en el navegador. Admite JPG o PNG de hasta 2 MB y 4096 píxeles por lado. La vista previa conserva los cambios en memoria.

Los tres retratos de personas ficticias se generaron con ImageGen integrado. Los JPG de 512 × 512 se incluyen en `apps/web/public/brand/control-centers/portraits/`. Se usaron estas instrucciones de generación.

- `employee-lucia`. Photorealistic staff-directory profile photo for a fictitious employee. A Latina quality coordinator in her late 30s with dark shoulder-length hair and a simple navy blazer over a pale blouse. Square, one person, straight-on head-and-shoulders framing. Center and fully show the face, eyes and hair inside the central 70 percent so a circular crop fits. Neutral soft gray background, soft daylight, a natural restrained smile, realistic skin texture. No text, watermark, logos or borders.
- `employee-marcos`. Photorealistic staff-directory profile photo for a fictitious employee. A Latino receiving supervisor in his early 40s with short black hair, close-trimmed beard and a plain charcoal work shirt. Square, one person, straight-on head-and-shoulders framing. Center and fully show the face, eyes and hair inside the central 70 percent so a circular crop fits. Neutral soft gray background, soft daylight, relaxed expression, realistic skin texture. No text, watermark, logos or borders.
- `employee-elena`. Photorealistic staff-directory profile photo for a fictitious employee. An Afro-Latina inspection technician in her early 30s with natural curly hair tied loosely back and a muted teal collared shirt. Square, one person, straight-on head-and-shoulders framing. Center and fully show the face, eyes and hair inside the central 70 percent so a circular crop fits. Neutral soft gray background, soft daylight, friendly neutral expression, realistic skin texture. No text, watermark, logos or borders.
