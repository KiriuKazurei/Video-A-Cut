import { createElement, type ReactNode } from 'react';
import { importRootLines, type AuthorizationGrant } from '../autoRun.ts';

/** Import roots are a separate authorization item from the visible assets and the script. */
export function ImportRootGrantList({ lines }: { lines: AuthorizationGrant[] }): ReactNode {
  const shown = lines.length > 0 ? lines : importRootLines([]);
  return createElement(
    'div',
    { className: 'auto-import-roots', 'data-testid': 'auto-import-roots' },
    createElement('strong', null, '导入根'),
    createElement('ul', null, shown.map((line) => createElement('li', { key: line.code }, line.label))),
  );
}
