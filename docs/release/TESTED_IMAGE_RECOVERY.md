# Recuperación de las imágenes verificadas en CI

Foundation security compara los IDs que ejecutaron API, web, PostgreSQL, Keycloak, SeaweedFS, ClamAV y sus servicios de inicialización con los IDs auditados. Tras superar el control final, exporta las seis referencias con Docker. El manifiesto vincula el tamaño y SHA-256 del archivo comprimido, la huella de la evidencia Trivy, el commit y la corrida. El ensayo recibe por separado la huella del manifiesto, rechaza diferencias antes de cargar y exige un almacén Docker vacío. Comprueba el inventario final, la plataforma y los seis IDs restaurados.

El repositorio es público. En PR de ramas del mismo repositorio y ejecuciones manuales, el archivo comprimido y el segundo almacén Docker existen en el entorno desechable. GitHub conserva `release-image-restore.json` dentro de la evidencia de CI. Este recibo registra los IDs de configuración y las huellas verificadas. El archivo contiene únicamente imágenes y se elimina al cerrar el ensayo.

Antes de una promoción, se necesita conservar el mismo paquete o sus imágenes verificadas en almacenamiento con acceso restringido y comprobar el digest del manifiesto en el registro de destino. El recibo de CI permite cotejar el contenido de esa copia. El digest de configuración local y el digest del manifiesto de registro identifican objetos distintos.

El ensayo valida que las imágenes se recuperan sin recompilar. El arranque funcional se prueba en la fase integrada de la misma corrida. La restauración coordinada de PostgreSQL, archivos e identidad y la aprobación de producción se comprueban por separado en el [control de salida](PRODUCTION_READINESS.md).
