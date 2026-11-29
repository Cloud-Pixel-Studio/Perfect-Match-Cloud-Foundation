# Design tool evaluation

Fecha de corte: 3 de noviembre de 2026.

| Candidato | Resultado | Razón principal |
| --- | --- | --- |
| Forge Space Branding MCP | No integrar | Repositorio archivado y sin mantenimiento activo. |
| LangChain design-agent | No integrar | Estado Alpha y plataforma mayor que la necesidad actual. |
| Open-AI-Design-Agent | Rechazado | Dependencia de servicio externo y superficie SSRF/proxy. |
| LogoLoom | Diferido | MCP útil, pero las rutas arbitrarias requieren hardening/allowlist. |
| agentic-design-system | No integrar | Sin licencia publicada y compatibilidad React no demostrada. |

El stack seleccionado usa SVG determinista, tokens CSS, Inter Variable, Lucide,
Next/React, Playwright y axe ya presentes. Imagegen integrado produjo únicamente
el hero abstracto original. No se añadieron dependencias ni servicios externos,
por lo que el costo operativo incremental del sistema de diseño es cero; el
costo de generación puntual depende del plan de la herramienta y no se registra
como costo recurrente del SaaS.

La evaluación no equivale a una auditoría permanente. Versiones, licencias y
riesgos deben revisarse otra vez antes de reconsiderar cualquiera de los MCP.

## Interfaz del producto · 29 de noviembre de 2026

| Herramienta | Uso en Perfect Match QMS | Requisito o límite |
| --- | --- | --- |
| Figma MCP oficial | Primera opción para diseño editable. Importar una pantalla sintética como capas y revisar componentes, variantes y variables con el equipo | Conexión de Figma pendiente. La escritura fuera de borradores requiere acceso de edición y un Full seat. [Guía en GitHub](https://github.com/figma/mcp-server-guide), [documentación de Figma](https://developers.figma.com/docs/figma-mcp-server/) |
| Penpot MCP | Alternativa para un lienzo editable autohospedado | Requiere operar Penpot y limitar el acceso del entorno de diseño. El plugin MCP puede ejecutar código dentro del lienzo. [Repositorio y configuración](https://github.com/penpot/penpot/blob/develop/mcp/README.md) |
| OpenDesign | Taller de prototipos con agentes locales. Útil para comparar direcciones y trabajar con HTML, JSX y tokens | Su plugin para Codex requiere un servicio local. La opción en la nube puede requerir autenticación adicional. Pilotar únicamente con material sintético. [OpenDesign](https://github.com/nexu-io/open-design), [plugin para Codex](https://github.com/nexu-io/open-design-agent-plugins) |
| Google Stitch SDK | API para generar variantes de una pantalla a partir de un brief y obtener HTML y capturas | Requiere credenciales. El repositorio identifica el SDK como no respaldado oficialmente por Google. Usarlo para explorar y reconstruir la opción elegida con componentes del QMS. [Stitch SDK](https://github.com/google-labs-code/stitch-sdk) |
| Adobe Firefly API | Imágenes e ilustraciones comerciales a partir de la guía de marca | Servicio externo para materiales de marketing aprobados. Requiere credenciales y validar el costo del proveedor según el uso. [Documentación de Firefly](https://developer.adobe.com/firefly-services/docs/firefly-api/) |
| Playwright MCP y Storybook | Inspección de navegación por un agente y catálogo interactivo de componentes, respectivamente | Ya se dispone de Playwright y axe para regresión. El catálogo se puede evaluar tras consolidar los componentes de las pantallas iniciales. [Playwright MCP](https://github.com/microsoft/playwright-mcp), [Storybook para Next.js](https://storybook.js.org/docs/get-started/frameworks/nextjs-vite) |

El primer piloto usa los roles nativos del proyecto. `product_interface_designer` define el flujo y entrega el prototipo. `frontend_engineer` implementa con Next.js y los tokens de marca. `ux_accessibility_reviewer` revisa jerarquía, interacción y accesibilidad. `qa_automation_engineer` verifica el recorrido con datos sintéticos y capturas. El equipo revisa una pantalla real antes de llevar sus patrones a otros módulos.

Para herramientas externas, usar un archivo de diseño dedicado con datos sintéticos. Preservar la identidad visual del producto y mantener los archivos de cliente, capturas de producción y credenciales fuera del flujo de diseño.
