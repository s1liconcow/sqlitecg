/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Guards for the Terraform template in terraform/.
 *
 * The module pre-creates the same databases the CLI creates, so its bundled
 * schema copies must stay byte-identical to the CLI's own schema files
 * (`npm run build` refreshes them via copy-assets). The managed sync job must
 * install the upstream Spanner package, and the npm package must ship the template.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function tfDefault(rel: string, variable: string): string | undefined {
  const re = new RegExp(`variable "${variable}" \\{[\\s\\S]*?\\n  default\\s*=\\s*"([^"]*)"`);
  return re.exec(read(rel))?.[1];
}

describe('terraform template', () => {
  it.each([
    ['src/db/schema.spanner.sql', 'terraform/modules/spannercg/schemas/schema.spanner.sql'],
    ['src/registry/schema.registry.sql', 'terraform/modules/spannercg/schemas/schema.registry.sql'],
  ])('%s is copied verbatim to %s (run `npm run build` to refresh)', (src, copy) => {
    expect(read(copy)).toBe(read(src));
  });

  it.each(['terraform/variables.tf', 'terraform/modules/spannercg/variables.tf'])(
    '%s defaults sync_spannercg_package to the upstream Spanner CLI',
    (rel) => {
      expect(tfDefault(rel, 'sync_spannercg_package')).toBe('@google-cloud/spannercg');
    }
  );

  it('root template and module default to the same CLI version', () => {
    expect(tfDefault('terraform/variables.tf', 'sync_spannercg_version')).toBe(
      tfDefault('terraform/modules/spannercg/variables.tf', 'sync_spannercg_version')
    );
  });

  it('ships the template (but not its tests) in the npm package', () => {
    const pkg = JSON.parse(read('package.json')) as { files: string[] };
    expect(pkg.files).toEqual(
      expect.arrayContaining([
        'terraform/*.tf',
        'terraform/*.md',
        'terraform/*.example',
        'terraform/modules/*/*.tf',
        'terraform/modules/*/schemas/*.sql',
      ])
    );
    expect(pkg.files.some((f) => f.includes('tftest'))).toBe(false);
  });
});
