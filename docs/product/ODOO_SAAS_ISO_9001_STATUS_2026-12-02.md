# ISO 9001 y paridad del QMS propio con Odoo · 2 diciembre 2026

Se comprobó la demo AWS `74d4914` con una sesión real de la empresa de práctica. La referencia Odoo sigue en `main@d89330cc1a8e9a2ea16992c9b49394f1dc481b7f`. El inventario compara sus 20 addons funcionales. Los dos placeholders `pm_qms_ai` y `pm_qms_portal` quedan fuera del conteo. Se inspeccionó código de Odoo y sus contratos. La verificación de esta fecha no ejecutó Odoo. [Inventario y fuentes originales](QMS_SCENARIO_COMPARISON_2026-11-18.md)

ISO publicó la sexta edición en septiembre de 2026. El pack interno de Odoo inspeccionado mantiene su bloqueo de activación. La publicación oficial y la liberación del contenido de Perfect Match se deciden por separado. [Edición oficial](https://www.iso.org/standard/9001) · [Pack de referencia y estado `draft`](https://github.com/Cloud-Pixel-Studio/perfect-match-qms/blob/d89330cc1a8e9a2ea16992c9b49394f1dc481b7f/addons/pm_qms_iso9001/content/iso9001_2026_implementation_pack_v1_draft.json)

## Qué puede hacer una empresa en la demo

| Recorrido | Disponible en la demo | Brecha para operar el recorrido completo |
| --- | --- | --- |
| Implantar desde cero | Proyecto guiado por unidad con responsables y fechas por paso. Registros de alcance y contexto, procesos, documentos, controles y evidencia, riesgos, objetivos, formación, auditorías planificadas, CAPA y revisión por dirección | Pack revisado por edición, aplicabilidad por requisito, generación del plan completo por fases y consolidación de evidencia y decisión de preparación por proyecto |
| Mejorar o ampliar | Proyectos diferenciados, ediciones y revisiones bajo autorización, ampliación de alcance y trazabilidad de referencias | Expediente transversal de impacto, fases y sedes, aprobación de cambios, reevaluación y línea base |
| Actualizar la edición | Recorrido guardado que indica cómo preservar el historial y planificar brechas | Perfil de origen y destino, línea base preservada, matriz de diferencias versionada, acciones por requisito y decisión independiente de transición |
| Migrar desde Odoo, Excel u otro QMS | Recorrido guardado y altas individuales bajo autorización | Importación de lotes, mapeos, duplicados contra el destino, procedencia, archivos, reconciliación y aceptación. Esta rama incorpora la comprobación local del CSV de inventario documental |
| Preparar una auditoría | Programa, plan, criterios, equipo, competencia, independencia, agenda y exportación HTML de planificación | Preparación consolidada, ejecución, hallazgos, informe emitido, seguimiento y cierre |

Los seis proyectos sintéticos devolvieron 44 pasos de guía. El catálogo marca 16 pasos con alguna brecha de producto: 3 de 8 en implantación inicial, 2 de 7 en mejora, 3 de 6 en migración, 4 de 8 en transición, 2 de 8 en auditoría y 2 de 7 en ampliación. Son pasos del producto. Algunos abren un registro de unidad y conservan una brecha de integración con el proyecto. El conteo de pasos no mide conformidad con la norma.

## Brecha por addon de referencia

| Addon de Odoo | Contraparte presente en el SaaS | Brecha frente al recorrido de referencia |
| --- | --- | --- |
| `pm_qms_action_center` | Bandeja de trabajo por responsabilidad y acciones trazables | Completar el cotejo de fuentes, filtros y notificaciones |
| `pm_qms_app` | Panel de empresa por rol y navegación operativa | Tablero ejecutivo con tendencias, vistas consolidadas y preparación global |
| `pm_qms_audit` | Programa y planificación con expediente HTML | Ejecución, hallazgo, vínculo a NCR desde el hallazgo, informe y cierre |
| `pm_qms_calibration` | Los controles pueden registrar actividades de verificación | Equipos, calibraciones, certificados, alertas y análisis fuera de tolerancia |
| `pm_qms_capa` | Investigación, plan, ejecución, eficacia y referencias de evidencia | Cotejo de informes y aceptación completa de variantes de Odoo |
| `pm_qms_core` | Empresa/sede, permisos, procesos y registros base | Consolidar el catálogo transversal y relaciones específicas pendientes |
| `pm_qms_cost_quality` | Sin un registro propio de costos de calidad | Costos por evento, COPQ, analítica y relación con revisión por dirección |
| `pm_qms_customer_quality` | Requisitos, comunicaciones, diseño y liberación. NCR y CAPA cubren parte de la respuesta | Reclamos y 8D/SCAR especializados, evaluación y seguimiento de proveedores |
| `pm_qms_documents` | Registro controlado, revisiones, aprobación, liberación, archivo privado y obsolescencia | Entrada masiva con procedencia y reconciliación, y cotejo de informes/exportaciones |
| `pm_qms_evidence` | Revisión independiente de evidencia y referencias versionadas | Consolidar evidencia por proyecto y requisito de la edición, y migrar evidencia histórica |
| `pm_qms_implementation` | Seis guías y proyectos persistentes, responsables, fechas, progreso y referencias por paso | Generador dependiente de un pack liberado, fases y línea base integral, revisión de preparación del proyecto |
| `pm_qms_iso9001` | Guías y registros de apoyo para ISO 9001 | Ediciones, perfiles, pack activable, aplicabilidad, comparación y transición controlada |
| `pm_qms_kpi` | Planes de objetivos versionados y mediciones contra metas históricas | Catálogo analítico, tendencias consolidadas y vinculación con proyectos y decisiones |
| `pm_qms_license` | Límites de almacenamiento y control comercial parcial por compañía | Contratación y enforcement de seats y addons por tenant. El modelo SaaS sustituye el esquema offline de Odoo |
| `pm_qms_management_review` | Acta versionada con revisión independiente | Captura consolidada de entradas, acciones vinculadas y seguimiento de acuerdos |
| `pm_qms_migration` | Alta individual de registros en demo. Esta rama añade prevalidación local documental | Importadores de documentos y evidencia, archivos, reconciliación, procedencia e historial |
| `pm_qms_ncr` | Registro e investigación, contención, disposición, cierre y enlace con CAPA | Cotejo de variantes y hallazgos de auditoría como origen |
| `pm_qms_pack_quality` | Validaciones de ingeniería y permisos para los módulos instalados | Control de calidad y liberación de packs, mapeos y contenido normativo |
| `pm_qms_people` | Directorio, cursos, asignaciones, sesiones, asistencia, evaluaciones y acuses | Cotejar cualificaciones y la matriz de competencia contra perfiles y puestos |
| `pm_qms_risk` | Riesgos, oportunidades, evaluaciones, revisión, tratamiento y referencias | Consolidación por programa y cotejo de informes/variantes |

Odoo tiene un alcance adicional comprobado para migración: sus asistentes procesan CSV de documentos y evidencia, incluidos adjuntos y relaciones. La evidencia no entra en estado aceptado. Sus paquetes y registros de ejecución de migración documentan autorización, ensayo y recuperación. La referencia no demuestra un importador universal capaz de reconstruir todas las firmas, eventos y revisiones de cualquier QMS. [Documentos](https://github.com/Cloud-Pixel-Studio/perfect-match-qms/blob/d89330cc1a8e9a2ea16992c9b49394f1dc481b7f/addons/pm_qms_migration/wizard/document_import_wizard.py) · [Evidencia](https://github.com/Cloud-Pixel-Studio/perfect-match-qms/blob/d89330cc1a8e9a2ea16992c9b49394f1dc481b7f/addons/pm_qms_migration/wizard/evidence_import_wizard.py)

## Primer avance de migración implementado en esta rama

En la guía de migración, los responsables de proyectos de la unidad pueden descargar una plantilla con identificador de origen, código, título, revisión y proceso de origen. La comprobación admite hasta 500 filas UTF-8 y 256 KB. Detecta estructura incorrecta, datos faltantes y duplicados dentro del CSV. Presenta errores por número de registro y una muestra de las filas válidas. El archivo y la vista previa quedan en el navegador y se descartan al salir del paso. El proyecto conserva su progreso.

## Cotejo con la unidad de destino · 3 diciembre 2026

La rama `codex/document-migration-destination` añade el cotejo de filas válidas con códigos de documentos y procesos de la unidad seleccionada. Exige permisos de proyectos, procesos y documentos en esa unidad. Detecta documentos existentes y procesos activos, archivados o ausentes. Si se alcanza el límite de lectura, los códigos ausentes quedan sin verificar. Solo solicita registros autorizados por unidad y revisa la identidad y los permisos antes de mostrar el resultado. El contenido del CSV permanece en el navegador.

El código documental es único en toda la compañía. Un código ausente en la unidad todavía requiere validación al crear el borrador. La demo AWS conserva la revisión indicada al principio del documento.

[Captura en escritorio claro](reviews/2026-12-03/document-migration/destination-light.png) · [Captura en móvil oscuro de 320 px](reviews/2026-12-03/document-migration/destination-dark.png)

## Alta de lotes de documentos en borrador · 3 diciembre 2026

La API `POST /documents/import-batches` admite entre 1 y 50 filas para una unidad. Cada fila contiene el proceso activo de destino, código, título y tipo documental, además del identificador, revisión y proceso de origen. La operación exige permisos de gestión de proyectos, autoría documental y lectura de procesos en la unidad. Repetir el mismo identificador de lote con los mismos datos devuelve el recibo original. El autor puede consultar ese recibo en `GET /documents/import-batches/{batch_id}?unit_id=…` con los permisos vigentes.

El lote crea documentos, primeras revisiones en borrador, procedencia y eventos de auditoría en una transacción. Un conflicto cancela el lote completo. El mensaje que devuelve un código ocupado tampoco identifica el documento ni la unidad que lo contiene. El alta deja los archivos pendientes de carga y las revisiones pendientes del flujo de aprobación.

## Confirmación y recibo desde la guía · 3 diciembre 2026

El recorrido de migración ofrece el alta a quienes pueden gestionar proyectos, consultar los procesos y documentos de la unidad y crear documentos. Tras comprobar un CSV válido, el responsable asigna un proceso activo del destino a cada proceso de origen y selecciona un tipo documental para el lote de hasta 50 filas. Los documentos de varios tipos se pueden dividir en lotes. La pantalla muestra la unidad, los mapeos y el identificador antes de confirmar. El CSV completo permanece en el navegador. La confirmación envía los datos necesarios para crear los borradores.

El usuario puede repetir el envío con el mismo identificador tras una interrupción y recuperar el recibo por ID desde el paso de inventario. El recibo relaciona cada identificador y revisión de origen con el borrador creado. Las comprobaciones de sesión y permisos abarcan el envío y la consulta del recibo. La creación pertenece al registro documental de la unidad, y el avance del proyecto conserva su revisión independiente.

Capturas con datos sintéticos y API simulada. [Confirmación en escritorio](reviews/2026-12-03/document-import-ui/import-confirmation-light.png) · [Recibo en móvil oscuro de 320 px](reviews/2026-12-03/document-import-ui/import-receipt-dark.png)

## Adjuntar PDF del origen y comprobar la recepción · 3 diciembre 2026

Desde un recibo, su autor puede consultar qué revisiones tienen un PDF faltante, aceptado, en cuarentena o rechazado. El usuario elige un registro de origen y confirma un PDF de hasta 20 MiB para la primera revisión en borrador. Se reutilizan el escaneo, la cuota, el almacenamiento privado y la bitácora de Documentos. Una revisión que ya contiene un archivo conserva ese contenido. El borrador continúa por el flujo documental de revisión y aprobación.

Después del envío, incluso si se pierde la respuesta, la guía comprueba el tamaño y el SHA-256 del PDF registrado en la revisión. Si tiene huella distinta, conserva el archivo existente y muestra el conflicto. El recibo original sigue siendo inmutable y la consulta del estado exige al autor y los permisos vigentes.

[Archivo seleccionado en escritorio](reviews/2026-12-03/document-import-files/import-file-review-light.png) · [PDF aceptado en móvil oscuro](reviews/2026-12-03/document-import-files/import-file-accepted-dark.png)

## Cotejo contra el manifiesto de origen · 3 diciembre 2026

Desde el recibo, el autor puede descargar una plantilla y comparar hasta 50 filas de una exportación adaptada a sus ocho columnas. Se cotejan el sistema, identificador, revisión y proceso de origen, el código y título documental, y el tamaño y SHA-256 de los PDF de destino. Se identifican registros ausentes en ambos sentidos, diferencias de metadatos, archivos faltantes o inesperados, archivos distintos y resultados de escaneo que requieren atención.

El CSV permanece en el navegador. Cada comparación y descarga vuelven a comprobar el acceso a la unidad y el estado de las revisiones. La descarga JSON incluye fecha, unidad, lote, responsable del cotejo, huella del manifiesto y resultados por registro para revisión independiente. El cotejo lee el tamaño y hash registrados durante la carga privada y conserva el estado del proyecto y la aprobación documental.

[Resultado en escritorio claro](reviews/2026-12-03/document-reconciliation/import-reconciliation-light.png) · [Resultado en móvil oscuro](reviews/2026-12-03/document-reconciliation/import-reconciliation-dark.png)

## Revisión independiente del lote · 3 diciembre 2026

La API `POST /documents/import-reviews` permite al autor presentar un lote cuando coinciden todos sus registros y los PDF esperados están aceptados por el escáner. Un registro de origen sin PDF se puede presentar si su revisión de destino tampoco tiene archivo. La base compara los metadatos normalizados con la procedencia y las revisiones antes de conservar una copia de los registros cotejados. La solicitud indica la huella del manifiesto y el CSV original permanece con el usuario. Repetir el mismo envío con el mismo ID conserva el expediente.

El revisor de la unidad necesita `projects.read` y `documents.review`. Puede consultar los expedientes presentados y, como persona distinta del autor, aceptar o devolver mediante `POST /documents/import-reviews/{review_id}/decision?unit_id=…`, con un motivo. Una aceptación verifica de nuevo los documentos y archivos registrados. Una devolución permite presentar una nueva conciliación y conserva la decisión previa. La bitácora conserva el actor y el cambio de estado junto con la huella del motivo. La aceptación del expediente conserva los estados propios de las revisiones documentales y del proyecto.

La guía muestra **Send for independent review** cuando el cotejo del lote coincide. El autor puede consultar sus expedientes por ID de lote. El revisor autorizado accede a la bandeja en el mismo paso, abre el expediente con los registros cotejados y registra la decisión. Si se pierde la respuesta, la interfaz conserva el identificador del envío o verifica la decisión registrada antes de indicar éxito. [Evidencia de recuperación](../recovery/MIGRATION_REVIEW_DURABILITY_2026-12-03.md)

[Bandeja en escritorio claro](reviews/2026-12-03/migration-review/migration-review-light.png) · [Bandeja en móvil oscuro](reviews/2026-12-03/migration-review/migration-review-dark.png)

Queda validar el flujo con inicio de sesión real e importar evidencias y revisiones históricas.

## Carga de PDF por manifiesto

El autor puede seleccionar hasta diez PDF de 20 MiB por tanda en la conciliación del recibo. Antes de enviar se comprueban tamaño, SHA-256 y correspondencia de los metadatos. Se muestran los PDF ya aceptados, faltantes, sin coincidencia o ambiguos. Cada archivo se procesa por separado mediante la carga privada, el escaneo y la cuota existentes. Cuando varios registros de origen comparten la misma huella, se puede recurrir a la selección individual del destino.

Si un PDF queda sin confirmar, la tanda se detiene y conserva la selección en la pestaña. Antes de reintentar se consulta el estado registrado de cada revisión. Un archivo ya aceptado con los mismos bytes se omite y el usuario puede adjuntar los pendientes. Después de cerrar la pestaña se puede recuperar el recibo y seleccionar de nuevo los archivos. La conciliación y la revisión independiente conservan su flujo.

[Carga interrumpida en escritorio claro](reviews/2026-12-03/document-bulk-pdfs/migration-bulk-pdfs-light.png) · [Carga interrumpida en móvil oscuro](reviews/2026-12-03/document-bulk-pdfs/migration-bulk-pdfs-dark.png)

## Importación de evidencia vinculada a controles

`POST /control-instance-evidence/import-batches` aplica hasta 50 registros a borradores vacíos de una implementación de control activa. La operación exige `projects.manage` y `control_instances.manage` en la unidad. Cada fila identifica el requisito de evidencia de destino por su ID de evidencia, el identificador y control de origen, y un resumen o una revisión documental. Los enlaces documentales exigen lectura de Documentos y una revisión liberada y limpia en el mismo proceso.

La API conserva el sistema, identificador y control originales. Una colisión revierte el lote completo junto con sus eventos de auditoría. El autor puede repetir el mismo envío y recuperar el recibo con `GET /control-instance-evidence/import-batches/{batch_id}?unit_id=…`. Las evidencias siguen en borrador y pasan por el envío y la revisión ordinarios.

En **Move from another QMS or files → Implement controls and supply evidence**, el autor puede buscar una implementación activa y asignar hasta 50 resúmenes a requisitos vacíos mediante un CSV. El CSV queda en el navegador hasta la confirmación. Si se pierde la respuesta, la pantalla permite repetir la solicitud con el mismo ID o recuperar el recibo. Los vínculos a revisiones liberadas pueden añadirse en **Controls & evidence** antes de presentar el borrador. Quedan pendientes la importación del historial de versiones, la conciliación de evidencias fuera de un control y la validación con OIDC real.

[Confirmación en escritorio](reviews/2026-12-03/control-evidence-migration/evidence-confirmation-light.png) · [Recibo en móvil](reviews/2026-12-03/control-evidence-migration/evidence-receipt-dark.png)

## Trabajo para superar la referencia funcional

Los 20 addons son el inventario de referencia. Para planificar la entrega, las brechas principales se agrupan en seis frentes con una prueba de salida concreta:

| Frente | Demostración que lo cierra |
| --- | --- |
| ISO 9001 e implantación | Implantar un proyecto con requisitos y aplicabilidad revisados, y completar una transición 2015 → 2026 conservando la línea base y el historial |
| Migración | Importar documentos y evidencias desde una exportación de Odoo, repetir un lote sin duplicados y reconciliar registros, adjuntos y procedencia |
| Auditorías | Ejecutar la auditoría, documentar hallazgos y NCR, emitir el informe y verificar el cierre |
| Clientes y proveedores | Gestionar una reclamación 8D, abrir una acción de proveedor SCAR y evaluar a un proveedor con evidencia |
| Calibración | Controlar vencimientos y determinar qué lotes o decisiones quedan afectados por un equipo fuera de tolerancia |
| Costos y desempeño | Medir el costo de mala calidad, analizar tendencias y seguir los acuerdos de la revisión por dirección |

En paralelo queda validar los habilitadores comerciales del SaaS, como contratación, seats y addons. Para demostrar una ventaja frente a Odoo se deben ejecutar los mismos escenarios con los mismos datos de práctica y comparar qué pasos quedan manuales, cómo se conserva la evidencia y qué decisiones puede verificar un revisor independiente.
