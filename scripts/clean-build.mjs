import { rmSync } from 'node:fs';
rmSync('dist', { recursive: true, force: true });
rmSync('native-dist', { recursive: true, force: true });
