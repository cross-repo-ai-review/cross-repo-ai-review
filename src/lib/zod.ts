import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

// API schemas import `z` from here so `.openapi()` is always available for spec generation.
extendZodWithOpenApi(z);

export { z };
