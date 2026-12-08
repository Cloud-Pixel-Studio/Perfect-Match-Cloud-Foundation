# Regresión de capacidad autenticada

Foundation security abre 16 sesiones OIDC independientes, repartidas entre dos cuentas sintéticas de empresas separadas. La prueba escala a 2, 8 y 16 sesiones concurrentes. Cada sesión ejecuta ocho recorridos de cuatro lecturas a través del mismo proxy web que usa la interfaz. El perfil completo mide 832 peticiones después del inicio de sesión.

- Ambas empresas verifican el usuario, la empresa activa y sus unidades.
- La primera consulta el registro de documentos y descarga un PDF liberado. Cada descarga compara el tamaño, SHA-256 y política de caché.
- La segunda consulta su directorio de empresas y comprueba que el PDF ajeno conserve su respuesta 404, incluso bajo concurrencia.
- El control exige el conteo completo, cero respuestas inesperadas, p95 de hasta 1.500 ms por operación y hasta 45 s por etapa. Comprueba la salud al terminar y cierra las sesiones creadas para el ensayo.

El recibo `authenticated-capacity.json` registra conteos, p95, máximo y peticiones observadas por segundo. Omite direcciones, identificadores de empresas y registros, credenciales y cuerpos de respuesta. La prueba acepta solo el entorno desechable, con direcciones de loopback fijas y volumen total limitado.

El perfil es cerrado. Cada sesión espera su respuesta antes de enviar la petición siguiente y el rendimiento observado se deriva del lote terminado. El tiempo de login queda fuera de las mediciones. Los umbrales son de regresión para CI. Aún se necesita medir la capacidad comercial con tráfico sostenido a tasa de llegadas fija, escrituras, archivos de tamaños representativos, recursos parecidos a los contratados y observación de colas, CPU, memoria y conexiones.

[Modelo de concurrencia y tasa de llegadas](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/) · [Umbrales de pruebas de carga](https://grafana.com/docs/k6/latest/using-k6/thresholds/)
