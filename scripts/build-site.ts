// Build the protected memo, the docs (from openmerit-core/README.md) and the browser scripts.
import {rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {buildMemo} from './build-memo.mjs';
import {buildDocs} from './build-docs.ts';
import './build-browser.ts';

const root = resolve(import.meta.dirname, '..');
await buildMemo(root);
await buildDocs(root);
// Never leave a previous Scout data policy build available to local previews or uploads.
await rm(join(root, 'site/scout/data-policy'), {recursive: true, force: true});
console.log('Built the protected memo, the docs and browser scripts.');
