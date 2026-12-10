import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The floating pgvector/pgvector:pg16 tag moved to pgvector 1.0.0 on 8 Dec 2026
// and changed the HNSW iterative-scan default under the E2E suite. Every CI
// reference is pinned to one digest, so an image bump is one deliberate change.
const repo = join(import.meta.dir, '../..');
const ciFiles = [
  ...readdirSync(join(repo, '.github/workflows')).filter(name => /\.ya?ml$/.test(name)).map(name => `.github/workflows/${name}`),
  'docker-compose.ci.yml',
  'docker-compose.test.yml',
  'scripts/ubicloud/setup-ci-vm.sh',
];

test('every CI pgvector image is pinned to the same digest', () => {
  const refs = ciFiles.flatMap(file =>
    readFileSync(join(repo, file), 'utf8').split('\n').filter(line => !line.trim().startsWith('#'))
      .flatMap(line => [...line.matchAll(/pgvector\/pgvector:[^\s'"]+/g)].map(match => ({ file, image: match[0] }))));
  expect(refs.length).toBeGreaterThan(0);
  for (const { file, image } of refs) expect(`${file}: ${image}`).toMatch(/: pgvector\/pgvector:pg16@sha256:[0-9a-f]{64}$/);
  expect(new Set(refs.map(ref => ref.image)).size).toBe(1);
});
