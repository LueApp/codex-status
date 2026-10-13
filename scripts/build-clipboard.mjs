import { mkdirSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

mkdirSync('native-dist', { recursive: true });
copyFileSync('native/PROTOCOL-LICENSE', 'native-dist/PROTOCOL-LICENSE');
if (process.platform === 'linux') {
  execFileSync(
    process.env.CC || 'cc',
    [
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-o',
      resolve('native-dist/clipboard-read-' + process.arch),
      'native/clipboard-read.c',
      '-ldl',
    ],
    { stdio: 'inherit' },
  );
  console.log('Bundled Linux clipboard reader built for ' + process.arch + '.');
}
