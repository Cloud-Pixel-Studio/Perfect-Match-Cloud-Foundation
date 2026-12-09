# Regresión de capacidad autenticada

Foundation security abre 16 sesiones OIDC independientes, repartidas entre dos cuentas sintéticas de empresas separadas. La prueba escala a 2, 8 y 16 sesiones concurrentes. Cada sesión ejecuta ocho recorridos de cuatro lecturas a través del mismo proxy web que usa la interfaz. El perfil completo mide 832 peticiones después del inicio de sesión.

- Ambas empresas verifican el usuario, la empresa activa y sus unidades.
- La primera consulta el registro de documentos y descarga un PDF liberado. Cada descarga compara el tamaño, SHA-256 y política de caché.
- La segunda consulta su directorio de empresas y comprueba que el PDF ajeno conserve su respuesta 404, incluso bajo concurrencia.
- El control exige el conteo completo, cero respuestas inesperadas, p95 de hasta 1.500 ms por operación y hasta 45 s por etapa. Comprueba la salud al terminar y cierra las sesiones creadas para el ensayo.

El recibo `authenticated-capacity.json` registra conteos, p95, máximo y peticiones observadas por segundo. Omite direcciones, identificadores de empresas y registros, credenciales y cuerpos de respuesta. La prueba acepta solo el entorno desechable, con direcciones de loopback fijas y volumen total limitado.

El primer perfil es cerrado. Cada sesión espera su respuesta antes de enviar la petición siguiente y el rendimiento observado se deriva del lote terminado.

## Carga a tasa fija con escrituras

Un segundo perfil programa 9.000 llegadas en tres etapas de 60 segundos a 25, 50 y 75 solicitudes por segundo. Usa 24 sesiones de dos empresas sin acumulación de peticiones en espera. Si una llegada se retrasa más de 500 ms o se queda sin sesión, el resultado registra la pérdida y falla el control. Los tiempos incluyen el intervalo desde la llegada programada hasta la respuesta. Cada etapa dispone de 15 segundos adicionales para completar solicitudes en curso, con el mismo umbral de p95 por operación.

- La empresa autorizada crea 360 borradores únicos. El ensayo lee todas las páginas del registro y de la bitácora y coteja los recibos con los 360 eventos del autor. Cada registro debe existir una sola vez y conservar empresa, unidad, proceso y estado.
- La otra empresa recibe las 180 denegaciones de creación esperadas y sigue sin acceder al PDF privado.
- El recibo agrega picos de CPU y memoria de los contenedores y conexiones, actividad y esperas por bloqueo de PostgreSQL. Exige al menos diez muestras por etapa. Las mediciones por muestreo pueden omitir picos breves.
- GitHub nombra los artefactos por intento. El control coteja commit, corrida e intento con el recibo para conservar la trazabilidad de las repeticiones.

Ambos perfiles excluyen el tiempo de inicio de sesión. Los umbrales son de regresión para CI. La capacidad comercial requiere un ensayo más largo, archivos de tamaños representativos y recursos acordes con la infraestructura contratada.

[Modelo de concurrencia y tasa de llegadas](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/) · [Umbrales de pruebas de carga](https://grafana.com/docs/k6/latest/using-k6/thresholds/)
