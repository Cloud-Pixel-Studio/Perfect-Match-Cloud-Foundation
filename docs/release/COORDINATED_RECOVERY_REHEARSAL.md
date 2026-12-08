# Ensayo de recuperación conjunta

Foundation security ensaya la recuperación después de la validación integrada y del control de las seis imágenes. Usa exclusivamente un runner Linux hospedado por GitHub, los datos sintéticos sembrados por esa corrida y la configuración de desarrollo generada allí.

1. Abre sesiones OIDC nuevas para cuatro cuentas. Registra una huella de la revisión liberada, las aprobaciones, las claves públicas de identidad y el PDF privado.
2. Detiene API y web antes de detener los servicios con estado. Verifica que PostgreSQL quedó apagado de forma limpia. Copia los volúmenes completos, incluidos PostgreSQL, Keycloak, SeaweedFS y las firmas de ClamAV.
3. Coteja los archivos comprimidos por SHA-256 y comprueba el rechazo de un checksum distinto. Restaura en los volúmenes vacíos de un proyecto Compose separado, con los usuarios y modos de los archivos preservados.
4. Arranca las mismas imágenes con los volúmenes recuperados y sin inicializadores. Con sesiones nuevas, comprueba la aprobación independiente, la bitácora, los bytes exactos del PDF y las denegaciones anónima y entre empresas.
5. Elimina los archivos temporales y el proyecto de restauración. Publica solo `coordinated-recovery.json`, con el SHA de origen, los controles superados y los tiempos observados.

`restore_seconds` mide desde la preparación del proyecto de destino hasta la validación funcional. `interruption_seconds` empieza al detener la aplicación de prueba e incluye la toma de la copia. La prueba conserva el registro que se verificó antes de detener las escrituras. El RPO y RTO comerciales requieren un ensayo en el entorno candidato, almacenamiento cifrado externo y cargas representativas.

La copia física corresponde al diseño de CI con PostgreSQL local, SeaweedFS de un nodo y Keycloak con `dev-file`. Para producción se necesitan procedimientos de respaldo y restauración de la topología contratada, incluido el almacén de identidad soportado por Keycloak. El ensayo no transfiere datos a la demo, no simula recuperación a un instante específico y no autoriza una salida comercial.

[Respaldo físico en PostgreSQL](https://www.postgresql.org/docs/18/backup-file.html) · [Volúmenes Docker](https://docs.docker.com/engine/storage/volumes/) · [Bases de datos de Keycloak](https://www.keycloak.org/server/db)
