import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv } from '../../worker/src/types';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';
interface SearchResponse {
  results: Array<{ id: string; snippet: string; path: string; archived?: boolean }>;
  recent: Array<{ id: string }>;
  hasMore: boolean;
}

const document = (text: string) =>
  JSON.stringify([
    {
      id: 'internal-block-uuid',
      type: 'paragraph',
      props: {},
      content: [{ type: 'text', text, styles: {} }],
      children: [],
    },
  ]);
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-search-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  db.sqlite.exec(
    "INSERT INTO users(id,username,name,email,created_at,updated_at) VALUES ('owner','owner','Owner','owner@example.test',1,1),('other','other','Other','other@example.test',1,1)",
  );
  const host = createHost(
    db,
    new FileBucket(join(directory, 'uploads')),
    { SESSION_SECRET: 'search-test-secret-at-least-32-characters' },
    '/nonexistent',
  );
  const auth = new Hono<AppEnv>();
  auth.get('/', async (c) => {
    await startSession(c, { userId: 'owner', createdAt: Date.now() });
    return c.text('ok');
  });
  const cookie = (await auth.request('http://localhost/', undefined, host.bindings)).headers
    .get('set-cookie')!
    .split(';')[0];
  const page = (
    id: string,
    title: string,
    content = '',
    type = 'doc',
    edited = Date.now(),
    owner = 'owner',
    parent: string | null = null,
  ) => {
    db.sqlite
      .prepare(
        "INSERT INTO pages_meta(id,title,type,scope,owner_id,parent_id,created_at,updated_at) VALUES (?,?,?,'personal',?,?,?,?)",
      )
      .run(id, title, type, owner, parent, edited, edited);
    db.sqlite.prepare('INSERT INTO page_content VALUES (?,?,?,?)').run(id, type, content, edited);
  };
  const search = async (q: string, options: Record<string, string> = {}) => {
    const response = await host.fetch(
      new Request(`http://localhost/api/search?${new URLSearchParams({ q, ...options })}`, {
        headers: { cookie },
      }),
    );
    assert.equal(response.status, 200);
    return (await response.json()) as SearchResponse;
  };
  const request = (path: string, method = 'GET', body?: unknown) => host.fetch(new Request(`http://localhost${path}`, {
    method, headers: { cookie, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }));
  return {
    db,
    page,
    search,
    request,
    async close() {
      await host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('search indexes displayed text across styled runs, nested blocks, math and URLs without exposing JSON metadata', async () => {
  const f = await fixture();
  try {
    const blocks = JSON.parse(document('검색'));
    blocks[0].content.push({ type: 'text', text: '어', styles: { bold: true } });
    blocks[0].children.push(JSON.parse(document('중첩 내용 %_\\ 특수문자'))[0]);
    blocks.push({
      id: 'math-id',
      type: 'mathBlock',
      props: { latex: 'E=mc^2' },
      content: [],
      children: [],
    });
    blocks.push({
      id: 'url-id',
      type: 'urlEmbed',
      props: { url: 'https://example.test/bookmark' },
      content: [],
      children: [],
    });
    f.page('doc', '테스트', JSON.stringify(blocks));
    for (const query of ['검색어', '중첩 내용', '%_\\', 'E=mc^2', 'example.test/bookmark'])
      assert.equal((await f.search(query)).results[0]?.id, 'doc', query);
    for (const query of ['paragraph', 'styles', 'internal-block-uuid', 'mathBlock'])
      assert.deepEqual((await f.search(query)).results, [], query);
    assert.ok((await f.search('검색어')).results[0].snippet.includes('검색어'));
    f.db.sqlite
      .prepare("UPDATE page_content SET content=? WHERE page_id='doc'")
      .run(document('새로운 본문'));
    assert.deepEqual((await f.search('검색어')).results, []);
    assert.equal((await f.search('새로운')).results[0].id, 'doc');
    f.db.sqlite.prepare("UPDATE pages_meta SET wrapped_key='encrypted-key' WHERE id='doc'").run();
    assert.equal(
      f.db.sqlite.prepare("SELECT content FROM page_search_text WHERE page_id='doc'").get()!
        .content,
      '',
    );
    assert.deepEqual((await f.search('새로운')).results, []);
  } finally {
    await f.close();
  }
});

test('archive filters before search ranking and recent limits, while retaining tree and direct link metadata', async () => {
  const f = await fixture();
  try {
    f.page('archive-parent', 'Archive Page', document('Archive keyword'), 'doc', 20);
    f.page('archive-child', 'Archive Child', document('Archive keyword'), 'doc', 22, 'owner', 'archive-parent');
    f.page('live', 'Archive keyword', document('Still visible'), 'doc', 1);
    f.page('inaccessible', 'Archive keyword', document('Invisible'), 'doc', 24, 'other');
    for (let index = 0; index < 51; index++)
      f.page(`other-archive-${index}`, 'Archive keyword', '', 'doc', 25 + index, 'owner', 'archive-parent');
    const changed = await f.request('/api/pages/archive-parent/archive', 'PUT', { archived: true });
    assert.ok(changed.ok, await changed.text());
    assert.deepEqual((await f.search('Archive keyword')).results.map(({ id }) => id), ['live']);
    assert.deepEqual((await f.search('', { recent: 'archive-child,live,inaccessible' })).recent.map(({ id }) => id), ['live']);
    const archived = await f.search('Archive Child', { contentStatus: 'archived', titleOnly: '1' });
    assert.deepEqual(archived.results.map(({ id, archived }) => [id, archived]), [['archive-child', true]]);
    assert.equal((await f.search('Archive keyword', { contentStatus: 'all' })).hasMore, true);
    const direct = await f.request('/api/pages/archive-child');
    assert.ok(direct.ok);
    assert.match((await direct.json() as { content: string }).content, /Archive keyword/);
    const tree = await (await f.request('/api/pages')).json() as { tree: { personal: Array<{
      id: string; archived?: boolean; children: Array<{ id: string; archived?: boolean }>;
    }> } };
    const parent = tree.tree.personal.find(({ id }) => id === 'archive-parent');
    assert.equal(parent?.archived, true);
    assert.equal(parent?.children.find(({ id }) => id === 'archive-child')?.archived, true);

    f.db.sqlite.exec(`INSERT INTO search_tokens(page_id,token_hash) VALUES
      ('live','token'),('archive-child','token'),('inaccessible','token')`);
    const blind = async (contentStatus?: string) => (await (await f.request('/api/search', 'POST', {
      tokens: ['token'], contentStatus,
    })).json() as SearchResponse).results.map(({ id, archived }) => [id, archived]);
    assert.deepEqual(await blind(), [['live', undefined]]);
    assert.deepEqual(await blind('archived'), [['archive-child', true]]);
    assert.deepEqual(await blind('all'), [['archive-child', true], ['live', undefined]]);
  } finally {
    await f.close();
  }
});

test('archiving a row invalidates the search cache and removes its value from the active database snippet', async () => {
  const f = await fixture();
  try {
    f.page('database', 'Projects', JSON.stringify({
      schema: { properties: [{ id: 'title', name: 'Name', type: 'title' }, { id: 'text', name: 'Detail', type: 'text' }] },
      rows: [{ id: 'row', pageId: 'row-page', cells: { title: 'Row', text: 'distinctive value' } }],
    }), 'database');
    f.page('row-page', 'Row', document('Row body'), 'doc', 1, 'owner', 'database');
    assert.equal((await f.search('distinctive value')).results[0]?.id, 'database');
    assert.ok((await f.request('/api/pages/row-page/archive', 'PUT', { archived: true })).ok);
    assert.deepEqual((await f.search('distinctive value')).results, []);
    assert.equal((await f.search('Row body', { contentStatus: 'archived' })).results[0]?.id, 'row-page');
    assert.ok((await f.request('/api/pages/row-page/archive', 'PUT', { archived: false })).ok);
    assert.equal((await f.search('distinctive value')).results[0]?.id, 'database');
  } finally {
    await f.close();
  }
});

test('database visible values, title-only/type/date filters and currently visible recent pages are real server filters', async () => {
  const f = await fixture();
  try {
    f.page('hidden', 'secret-parent-name', document('secret'), 'doc', Date.now(), 'other');
    f.page('body', '일반 문서', document('공통 검색어'), 'doc', Date.now(), 'owner', 'hidden');
    f.page('title', '공통 검색어', document('제목 일치'), 'doc', 1);
    f.page(
      'db',
      '데이터',
      JSON.stringify({
        schema: {
          properties: [
            { id: 'title', name: '업무', type: 'title' },
            { id: 'internal-property-id', name: '속성', type: 'text' },
          ],
        },
        rows: [{ id: 'internal-row-id', cells: { title: '공통 검색어' } }],
      }),
      'database',
    );
    const matches = await f.search('공통 검색어');
    assert.equal(matches.results[0].id, 'title');
    assert.deepEqual(
      matches.results
        .slice(1)
        .map((row) => row.id)
        .sort(),
      ['body', 'db'],
    );
    assert.equal(matches.results.find((row) => row.id === 'body')!.path, '');
    assert.deepEqual(
      (await f.search('공통', { titleOnly: '1' })).results.map((row) => row.id),
      ['title'],
    );
    assert.deepEqual(
      (await f.search('공통', { type: 'database' })).results.map((row) => row.id),
      ['db'],
    );
    assert.deepEqual((await f.search('공통', { days: '7' })).results.map((row) => row.id).sort(), [
      'body',
      'db',
    ]);
    for (const query of ['internal-property-id', 'internal-row-id', 'secret-parent-name'])
      assert.deepEqual((await f.search(query)).results, []);
    const recent = await f.search('', { recent: 'hidden,body,missing,db' });
    assert.deepEqual(
      recent.recent.map((row) => row.id),
      ['body', 'db'],
    );
    f.db.sqlite.prepare("DELETE FROM page_content WHERE page_id='body'").run();
    assert.deepEqual((await f.search('공통', { type: 'doc', days: '7' })).results, []);
  } finally {
    await f.close();
  }
});

test('title relevance is applied before the result limit; explicit sorting, literal wildcards and Unicode normalization work', async () => {
  const f = await fixture();
  try {
    f.page('exact', 'needle', document('old title match'), 'doc', 1);
    for (let index = 0; index < 65; index++)
      f.page(`body-${index}`, `Body ${index}`, document('needle'), 'doc', index + 1000);
    const ranked = await f.search('needle');
    assert.equal(ranked.results[0].id, 'exact');
    assert.equal(ranked.results.length, 50);
    assert.equal(ranked.hasMore, true);
    assert.equal((await f.search('needle', { sort: 'edited-desc' })).results[0].id, 'body-64');
    assert.equal((await f.search('needle', { sort: 'toString' })).results[0].id, 'exact');
    f.page('unicode', 'ＦＯＯ 한글', document('100% literal_under slash\\ TEST'));
    for (const query of ['foo', '한글', '100%', 'literal_under', 'slash\\', 'test'])
      assert.equal((await f.search(query)).results[0]?.id, 'unicode', query);
    assert.equal((await f.search('%')).results.length, 1);
    f.page('ligatures', 'Ligatures', document('ﬃ'.repeat(100) + 'needle'));
    assert.ok(
      (await f.search('needle')).results
        .find((row) => row.id === 'ligatures')!
        .snippet.includes('needle'),
    );
  } finally {
    await f.close();
  }
});

test('search migration backfills existing content without a rewrite', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-search-migration-')),
    previous = join(directory, 'previous');
  mkdirSync(previous);
  for (const name of readdirSync(resolve('../worker/migrations')).filter(
    (name) => name.endsWith('.sql') && name < '0008',
  ))
    copyFileSync(resolve('../worker/migrations', name), join(previous, name));
  const path = join(directory, 'quilt.sqlite');
  let db = new SqliteDatabase(path, previous);
  try {
    db.sqlite.exec(
      "INSERT INTO users(id,username,created_at,updated_at) VALUES ('owner','owner',1,1); INSERT INTO pages_meta(id,title,type,scope,owner_id,created_at,updated_at) VALUES ('old','Old','doc','personal','owner',1,1)",
    );
    db.sqlite
      .prepare("INSERT INTO page_content VALUES ('old','doc',?,1)")
      .run(document('기존 본문'));
    db.close();
    db = new SqliteDatabase(path, resolve('../worker/migrations'));
    assert.equal(
      db.sqlite.prepare("SELECT dirty FROM page_search_text WHERE page_id='old'").get()!.dirty,
      1,
    );
    const { searchPages } = await import('../src/search');
    const { getPage } = await import('../../worker/src/db/pages');
    const result = searchPages(
      db,
      [(await getPage(db.binding(), 'old'))!],
      new URLSearchParams({ q: '기존' }),
    );
    assert.equal(result.results[0].id, 'old');
    assert.equal(
      db.sqlite.prepare("SELECT dirty FROM page_search_text WHERE page_id='old'").get()!.dirty,
      0,
    );
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('database search follows authoritative row-page titles and displayed option/formula values', async () => {
  const f = await fixture();
  try {
    f.page(
      'db',
      '업무 데이터',
      JSON.stringify({
        schema: {
          properties: [
            { id: 'name', name: '이름', type: 'title' },
            {
              id: 'status',
              name: '상태',
              type: 'select',
              options: [{ id: 'opaque-option-id', name: '완료 표시', color: 'green' }],
            },
            { id: 'calc', name: '수식', type: 'formula', formula: '"계산된 검색어"' },
            { id: 'relation', name: '연결', type: 'relation', relation: { databaseId: 'hidden' } },
          ],
        },
        rows: [
          {
            id: 'r1',
            pageId: 'child',
            cells: {
              name: '오래된 이름',
              status: 'opaque-option-id',
              relation: ['private-row-id'],
            },
          },
        ],
      }),
      'database',
    );
    assert.ok((await f.search('오래된 이름')).results.some((row) => row.id === 'db'));
    assert.equal(
      f.db.sqlite.prepare("SELECT dirty FROM page_search_text WHERE page_id='db'").get()!.dirty,
      0,
    );
    f.page('child', '실제 행 제목', document('행 본문'), 'doc', Date.now(), 'owner', 'db');
    assert.equal(
      f.db.sqlite.prepare("SELECT dirty FROM page_search_text WHERE page_id='db'").get()!.dirty,
      1,
    );

    for (const query of ['실제 행 제목', '완료 표시', '계산된 검색어'])
      assert.ok(
        (await f.search(query)).results.some((row) => row.id === 'db'),
        query,
      );
    for (const query of ['오래된 이름', 'opaque-option-id', 'private-row-id'])
      assert.deepEqual((await f.search(query)).results, [], query);
    f.db.sqlite.prepare("UPDATE pages_meta SET title='수정된 행 제목' WHERE id='child'").run();
    assert.equal(
      f.db.sqlite.prepare("SELECT dirty FROM page_search_text WHERE page_id='db'").get()!.dirty,
      1,
    );
    assert.ok((await f.search('수정된 행 제목')).results.some((row) => row.id === 'db'));
    assert.deepEqual((await f.search('실제 행 제목')).results, []);
  } finally {
    await f.close();
  }
});
