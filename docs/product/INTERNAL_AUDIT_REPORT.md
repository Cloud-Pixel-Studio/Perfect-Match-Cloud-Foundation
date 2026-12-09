# Informe y cierre de auditoría interna

En **Internal audits → Report**, el auditor líder revisa los resultados de la
agenda, la evidencia documental y los hallazgos. Cada actividad activa requiere
un resultado. Una actividad no realizada o un hallazgo activo de tipo no
conformidad requiere que el informe explique el seguimiento.

1. El auditor líder completa la conclusión y, cuando corresponda, el
   seguimiento. **Submit for review** guarda la versión de informe y cambia la
   auditoría a **Reporting**. El sistema fija la fecha de fin de trabajo y
   comprueba que los resultados coincidan con la vista que el auditor revisó.
2. El revisor con permiso **audits.review** y ajeno al equipo de la auditoría
   consulta esa versión. Puede **Approve and close audit** o **Return for
   correction**. Registra el motivo de su decisión. La devolución vuelve a
   ejecución y conserva la versión devuelta en el historial.
3. La aprobación registra el cierre, el responsable y la fecha. **Download
   printable report** genera un HTML con datos de la versión aprobada, la
   huella de evidencia y la revisión. Se puede imprimir o guardar como PDF
   desde el navegador.
4. **Execution** sigue disponible en lectura durante la revisión y tras el
   cierre. Calidad puede abrir una NCR desde un hallazgo vigente de no
   conformidad incluso después del cierre y continuar hacia CAPA. La apertura
   de una NCR conserva el informe aprobado y su huella.

El informe usa una copia de la agenda activa, la última versión de cada
resultado y las referencias de los hallazgos, incluidos los retirados. El
resultado que originó cada hallazgo sigue identificado aunque exista una versión
posterior. La descarga comprueba de nuevo el permiso actual y la identidad de la
versión. Las narrativas del informe quedan fuera de la bitácora técnica. La
conclusión aprobada también aparece en la ficha de auditoría para sus lectores.

La migración 0083 agrega tablas de versiones y decisiones con seguridad por fila
forzada. Cada informe o decisión se guarda junto con su cambio de estado y
evento de bitácora. La repetición del comando conserva el mismo resultado. La
reversión se bloquea cuando existen informes.

## Avance frente al inventario de Odoo

| Opción del inventario | Recorrido local del SaaS |
| --- | --- |
| B033 · Reporting | Informe versionado con validación de agenda, evidencias y seguimiento. |
| B027 · Complete | Revisión independiente, cierre con actor y fecha y exportación imprimible. |
| B037 · Create NCR | Borrador rastreable desde el hallazgo, con continuación durante y después de la revisión. |

El inventario completo conserva la versión que se auditó originalmente. Dentro
del módulo quedan por cubrir la emisión y aceptación de hallazgos como
decisiones explícitas, el seguimiento del hallazgo hasta su cierre y los casos
de cancelación de una auditoría ya iniciada. Fuera de auditoría siguen las brechas
del inventario por módulo. [Inventario comparativo](reviews/2026-11-14/ODOO_SAAS_OPTION_BY_OPTION.md)

[Trabajo de campo y cierre en el código de Odoo](https://github.com/Cloud-Pixel-Studio/perfect-match-qms/blob/d89330cc1a8e9a2ea16992c9b49394f1dc481b7f/addons/pm_qms_audit/models/audit.py#L266)

## Capturas con datos sintéticos

- [Presentación del informe en móvil oscuro](assets/audit-report/mobile-dark.png)
- [Informe aprobado en escritorio claro](assets/audit-report/desktop-light.png)

Los flujos de Chromium usan respuestas interceptadas. Las sesiones de prueba,
los permisos, la persistencia, las devoluciones, los reintentos, la reversión y
la restauración se comprueban aparte con FastAPI y PostgreSQL.
