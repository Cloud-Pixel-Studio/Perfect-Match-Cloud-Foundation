# Recuperación ante interrupciones en la migración documental

## Resultado validado

| Escenario | Resultado |
| --- | --- |
| Se pierde la respuesta al presentar un lote para revisión | La aplicación conserva el identificador y los mismos datos para reintentar. El servidor devuelve el expediente ya guardado. El registro de revisiones también permite localizarlo por lote. |
| Se pierde la respuesta al aceptar o devolver | La interfaz vuelve a leer el expediente. Si coinciden la decisión, el revisor y el motivo, confirma el resultado guardado. Si aún es incierto, mantiene la misma decisión para el reintento. |
| Se interrumpe el proceso de PostgreSQL después de confirmar | En PostgreSQL 18 desechable, con `fsync`, `synchronous_commit` y `full_page_writes` activos, se detuvo el proceso con `pg_ctl -m immediate` y se reinició sobre el mismo almacenamiento. Una fila de procedencia, dos expedientes y cuatro eventos de auditoría confirmados coincidieron íntegramente antes y después del reinicio. Una fila sintética de una transacción sin confirmar no apareció tras la recuperación. |
| Se recupera una copia anterior | El checkpoint cifrado `CP-MIGRATION-REVIEW-DB-20261203T195713Z` restauró en una base aislada la procedencia de la migración `0075`. Para la demo existe un ensayo anterior de restauración PostgreSQL con datos sintéticos. [Historial de recuperación](RECOVERY_CHECKPOINTS.md) |

La prueba de reinicio conserva el mismo disco. La validación del archivo privado y la identidad usa sus ensayos respectivos. El CSV, el PDF que aún no llegó al servidor y los borradores de la interfaz pueden requerir nueva selección si se cierra la pestaña. Los fallos de conexión se muestran con un resultado pendiente de confirmación cuando corresponde.

## Continuidad de producción por validar

- Conmutación de PostgreSQL entre zonas, recuperación a un punto en el tiempo y backups cifrados fuera del entorno principal. [RDS Multi-AZ](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZSingleStandby.html) · [Restauración a un punto en el tiempo](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html)
- Recuperación coordinada de la base, archivos privados y configuración de identidad. Probar el cotejo entre registros restaurados y objetos mediante hashes y comprobar que el aislamiento entre empresas se conserva.
- Medir RPO (datos confirmados que pueden perderse) y RTO (tiempo para restablecer el servicio) en ensayos de pérdida de una instancia, del almacenamiento y de una zona. Acordar los objetivos por escenario con evidencia de tiempos y alertas. [Estrategia de recuperación de base de datos](https://docs.aws.amazon.com/prescriptive-guidance/latest/dr-standard-edition-amazon-rds/design-cross-region-dr.html)
