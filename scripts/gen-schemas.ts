import { writeFileSync } from 'node:fs';
import { renderSchemas } from '../libs/contracts/json-schema';

for (const [file, content] of Object.entries(renderSchemas())) writeFileSync(file, content);
