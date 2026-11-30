import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv, Workspace, Page } from '../../worker/src/types';
import { startSession } from '../../worker/src/lib/session';
import { createHost } from '../src/app';
import { SqliteDatabase, FileBucket } from '../src/storage';

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'quilt-permissions-'));
  const db = new SqliteDatabase(join(directory, 'quilt.sqlite'), resolve('../worker/migrations'));
  db.sqlite
    .exec(`INSERT INTO users(id,username,name,email,email_verified,created_at,updated_at) VALUES
    ('owner','owner','Owner','owner@example.test',1,1,1),('guest','guest','Guest','guest@example.test',1,1,1),('other','other','Other','other@example.test',1,1,1);`);
  const host = createHost(
    db,
    new FileBucket(join(directory, 'uploads')),
    { SESSION_SECRET: 'permissions-test-secret-at-least-32-characters' },
    '/nonexistent',
  );
  const auth = new Hono<AppEnv>();
  auth.get('/:id', async (c) => {
    await startSession(c, { userId: c.req.param('id'), createdAt: Date.now() });
    return c.text('ok');
  });
  const cookies: Record<string, string> = {};
  for (const id of ['owner', 'guest', 'other'])
    cookies[id] = (await auth.request(`http://localhost/${id}`, undefined, host.bindings)).headers
      .get('set-cookie')!
      .split(';')[0];
  const req = (id: string, path: string, method = 'GET', body?: unknown, workspace?: string) =>
    host.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          cookie: cookies[id] ?? '',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(workspace ? { 'X-Workspace-Id': workspace } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const w = (
    (await (await req('owner', '/api/workspaces', 'POST', { name: 'Shared space' })).json()) as {
      workspace: Workspace;
    }
  ).workspace;
  const page = async (title: string, parentId?: string) =>
    (await (await req('owner', '/api/pages', 'POST', { title, parentId }, w.id)).json()) as Page;
  const root = await page('Shared needle'),
    child = await page('Child needle', root.id),
    privatePage = await page('Secret needle');
  const endpoint = `/api/pages/${root.id}/sharing`;
  const grant = (permission: string, email = 'guest@example.test') =>
    req('owner', endpoint + '/people', 'POST', { email, permission });
  return {
    db,
    host,
    w,
    root,
    child,
    privatePage,
    req,
    endpoint,
    grant,
    close() {
      host.rooms.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('page guests get only invited pages and inherited children; view/comment/edit/full permissions are enforced on every write path', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.req('guest', f.endpoint)).status, 403);
    assert.equal(
      (
        await f.req('guest', f.endpoint + '/people', 'POST', {
          email: 'other@example.test',
          permission: 'full',
        })
      ).status,
      403,
    );
    assert.equal((await f.grant('view')).status, 200);
    assert.equal((await f.req('guest', `/api/history/${f.root.id}`)).status, 403);
    const doc = (await (await f.req('guest', `/api/pages/${f.root.id}`)).json()) as Page & {
      permission: string;
    };
    assert.equal(doc.permission, 'view');
    assert.equal((await f.req('guest', `/api/pages/${f.child.id}`)).status, 200);
    assert.equal((await f.req('guest', `/api/pages/${f.privatePage.id}`)).status, 403);
    const spaces = (await (await f.req('guest', '/api/workspaces')).json()) as {
      workspaces: Workspace[];
    };
    assert.equal(spaces.workspaces[0].role, 'guest');
    const tree = (await (await f.req('guest', '/api/pages', 'GET', undefined, f.w.id)).json()) as {
      tree: { personal: Page[]; teams: unknown; shared: Array<Page & { children: Page[] }> };
    };
    assert.deepEqual(tree.tree.personal, []);
    assert.equal(tree.tree.shared[0].id, f.root.id);
    assert.equal(tree.tree.shared[0].children[0].id, f.child.id);
    const search = (await (
      await f.req('guest', '/api/search?q=needle', 'GET', undefined, f.w.id)
    ).json()) as { results: Page[] };
    assert.deepEqual(search.results.map((p) => p.id).sort(), [f.root.id, f.child.id].sort());
    for (const [path, method, body] of [
      [`/api/pages/${f.root.id}`, 'PUT', { title: 'forbidden' }],
      [`/api/pages/${f.root.id}/content`, 'PUT', { content: 'bad' }],
      [`/api/pages/${f.root.id}/content`, 'POST', { content: 'bad' }],
      [`/api/pages/${f.root.id}/reorder`, 'PUT', { order: 0 }],
      [`/api/pages/${f.root.id}`, 'DELETE', undefined],
      [`/api/comments/${f.root.id}`, 'POST', { text: 'not allowed' }],
      [`/api/database/${f.root.id}`, 'PUT', {}],
      [f.endpoint, 'PUT', { access: 'workspace', permission: 'full' }],
    ] as const)
      assert.equal((await f.req('guest', path, method, body)).status, 403, path);
    assert.equal((await f.req('guest', `/api/favorites/${f.root.id}`, 'PUT')).status, 200);
    await f.grant('comment');
    assert.equal(
      (await f.req('guest', `/api/comments/${f.root.id}`, 'POST', { text: 'A comment' })).status,
      200,
    );
    assert.equal(
      (await f.req('guest', `/api/pages/${f.root.id}`, 'PUT', { title: 'no' })).status,
      403,
    );
    await f.grant('edit');
    assert.equal((await f.req('guest', `/api/history/${f.root.id}`)).status, 200);
    assert.equal(
      (await f.req('guest', `/api/pages/${f.root.id}`, 'PUT', { title: 'Edited' })).status,
      200,
    );
    assert.equal(
      (
        await f.req('guest', f.endpoint + '/people', 'POST', {
          email: 'other@example.test',
          permission: 'view',
        })
      ).status,
      403,
    );
    await f.grant('full');
    assert.equal(
      (
        await f.req('guest', f.endpoint + '/people', 'POST', {
          email: 'other@example.test',
          permission: 'view',
        })
      ).status,
      200,
    );
    assert.equal((await f.req('guest', f.endpoint + '/people/owner', 'DELETE')).status, 400);
    assert.equal((await f.req('guest', f.endpoint + '/people/guest', 'DELETE')).status, 400);
    assert.equal((await f.req('guest', `/api/workspaces/${f.w.id}`)).status, 403);
    assert.equal(
      f.db.sqlite
        .prepare('SELECT COUNT(*) AS n FROM workspace_members WHERE user_id=? AND workspace_id=?')
        .get('guest', f.w.id)?.n,
      0,
    );
    await f.req('owner', f.endpoint + '/people/guest', 'DELETE');
    assert.equal((await f.req('guest', `/api/pages/${f.root.id}`)).status, 403);
    assert.equal((await f.req('guest', `/api/pages/${f.child.id}`)).status, 403);
    assert.equal((await f.req('guest', '/api/pages', 'GET', undefined, f.w.id)).status, 403);
  } finally {
    f.close();
  }
});

test('general workspace access, strongest inherited grants, restricted team pages and restore preserve permissions', async () => {
  const f = await fixture();
  try {
    f.db.sqlite
      .prepare("INSERT INTO workspace_members VALUES (?,?,'member',1)")
      .run(f.w.id, 'guest');
    f.db.sqlite
      .prepare('INSERT INTO team_members(team_id,user_id,joined_at) VALUES (?,?,1)')
      .run(f.w.defaultTeamId!, 'guest');
    assert.equal(
      (await f.req('owner', f.endpoint, 'PUT', { access: 'workspace', permission: 'view' })).status,
      200,
    );
    assert.equal(
      ((await (await f.req('guest', `/api/pages/${f.child.id}`)).json()) as { permission: string })
        .permission,
      'view',
    );
    await f.req('owner', `/api/pages/${f.child.id}/sharing/people`, 'POST', {
      email: 'guest@example.test',
      permission: 'edit',
    });
    assert.equal(
      ((await (await f.req('guest', `/api/pages/${f.child.id}`)).json()) as { permission: string })
        .permission,
      'edit',
    );
    await f.req('owner', f.endpoint, 'PUT', { access: 'workspace', permission: 'full' });
    assert.equal(
      ((await (await f.req('guest', `/api/pages/${f.child.id}`)).json()) as { permission: string })
        .permission,
      'full',
    );
    await f.req('owner', f.endpoint, 'PUT', { access: 'restricted', permission: 'view' });
    assert.equal((await f.req('guest', `/api/pages/${f.root.id}`)).status, 403);
    assert.equal((await f.req('guest', `/api/pages/${f.child.id}`)).status, 200);
    const parentInfo = (await (
      await f.req('guest', `/api/pages/${f.child.id}/sharing`)
    ).json()) as { inherited: unknown };
    assert.equal(parentInfo.inherited, null);
    // Sharing a team page with a restricted audience must override the old team-wide default.
    const teamPage = (await (
      await f.req(
        'owner',
        '/api/pages',
        'POST',
        { title: 'Restricted team', scope: 'team', teamId: f.w.defaultTeamId },
        f.w.id,
      )
    ).json()) as Page;
    const teamChild = (await (
      await f.req(
        'owner',
        '/api/pages',
        'POST',
        {
          title: 'Restricted team child',
          parentId: teamPage.id,
          scope: 'team',
          teamId: f.w.defaultTeamId,
        },
        f.w.id,
      )
    ).json()) as Page;
    await f.req('owner', `/api/pages/${teamPage.id}/sharing`, 'PUT', {
      access: 'restricted',
      permission: 'view',
    });
    assert.equal((await f.req('guest', `/api/pages/${teamPage.id}`)).status, 403);
    assert.equal((await f.req('guest', `/api/pages/${teamChild.id}`)).status, 403);
    await f.req('owner', `/api/pages/${teamPage.id}`, 'DELETE');
    const trash = (await (await f.req('owner', '/api/trash')).json()) as {
      items: Array<{ trashId: string; title: string }>;
    };
    const rootTrash = trash.items.find((item) => item.title === 'Restricted team')!;
    const guestTrash = (await (await f.req('guest', '/api/trash')).json()) as { items: unknown[] };
    assert.deepEqual(guestTrash.items, []);
    assert.equal(
      (await f.req('guest', `/api/trash/${rootTrash.trashId}/restore`, 'POST')).status,
      403,
    );
    assert.equal(
      (await f.req('owner', `/api/trash/${rootTrash.trashId}/restore`, 'POST')).status,
      200,
    );
    assert.equal((await f.req('guest', `/api/pages/${teamPage.id}`)).status, 403);
    assert.equal(
      (await f.req('owner', f.endpoint, 'PUT', { access: 'web', permission: 'admin' })).status,
      400,
    );
    assert.equal((await f.grant('view', 'owner@example.test')).status, 400);
  } finally {
    f.close();
  }
});

test('link access reads the live page without publication; anonymous reads and signed-in role checks stay separate and unlisted', async () => {
  const f = await fixture();
  try {
    const link = `/api/link-pages/${f.root.id}`;
    assert.equal((await f.req('', link)).status, 404);
    assert.equal(
      (await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'full' })).status,
      400,
    );
    assert.equal(
      (await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'view' })).status,
      200,
    );
    const publicResult = await f.req('', link);
    assert.equal(publicResult.status, 200);
    assert.equal(publicResult.headers.get('cache-control'), 'no-store');
    const value = (await publicResult.json()) as Record<string, unknown>;
    assert.equal(value.permission, 'view');
    assert.equal(value.title, f.root.title);
    assert.equal('ownerId' in value, false);
    assert.equal('people' in value, false);
    assert.equal((await f.req('', `/api/link-pages/${f.child.id}`)).status, 200);
    assert.equal((await f.req('', `/api/link-pages/${f.privatePage.id}`)).status, 404);
    assert.equal((await f.req('', `/api/pages/${f.root.id}`)).status, 401);
    assert.equal(
      (await f.req('guest', `/api/pages/${f.root.id}`, 'PUT', { title: 'forbidden' })).status,
      403,
    );
    const tree = (await (await f.req('guest', '/api/pages')).json()) as {
      tree: { shared: unknown[] };
    };
    assert.deepEqual(tree.tree.shared, []);
    const workspaces = (await (await f.req('guest', '/api/workspaces')).json()) as {
      workspaces: unknown[];
    };
    assert.deepEqual(workspaces.workspaces, []);
    const search = (await (await f.req('guest', '/api/search?q=needle')).json()) as {
      results: unknown[];
    };
    assert.deepEqual(search.results, []);
    await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'comment' });
    assert.equal(
      (await f.req('guest', `/api/comments/${f.root.id}`, 'POST', { text: 'A link comment' }))
        .status,
      200,
    );
    assert.equal(
      (await f.req('guest', `/api/pages/${f.root.id}`, 'PUT', { title: 'still forbidden' })).status,
      403,
    );
    await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'edit' });
    assert.equal(
      (await f.req('guest', `/api/pages/${f.root.id}`, 'PUT', { title: 'Edited through link' }))
        .status,
      200,
    );
    assert.equal(
      (
        await f.req('owner', `/api/pages/${f.child.id}`, 'PUT', {
          wrappedKey: 'encrypted-page-key',
        })
      ).status,
      200,
    );
    assert.equal((await f.req('', `/api/link-pages/${f.child.id}`)).status, 404);
    assert.equal((await f.req('guest', `/api/pages/${f.child.id}`)).status, 403);
    assert.equal(
      (await f.req('guest', f.endpoint, 'PUT', { access: 'workspace', permission: 'full' })).status,
      403,
    );
    assert.equal(
      (await f.req('', `/api/comments/${f.root.id}`, 'POST', { text: 'anonymous write' })).status,
      401,
    );
    const content = (text: string) =>
      JSON.stringify([
        {
          id: 'one',
          type: 'paragraph',
          props: {},
          content: [{ type: 'text', text, styles: {} }],
          children: [],
        },
      ]);
    assert.equal(
      (
        await f.req('guest', `/api/pages/${f.root.id}/content`, 'PUT', {
          content: content('Current live content'),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await f.req('owner', `/api/hosting/pages/${f.root.id}/publication`, 'PUT', {
          title: 'Published snapshot',
          content: content('Snapshot content'),
        })
      ).status,
      200,
    );
    const publication = (await (
      await f.req('owner', `/api/hosting/pages/${f.root.id}/publication`)
    ).json()) as { publication: { slug: string } };
    assert.match(
      ((await (await f.req('', link)).json()) as { content: string }).content,
      /Current live content/,
    );
    assert.match(
      (
        (await (await f.req('', `/api/public/${publication.publication.slug}`)).json()) as {
          content: string;
        }
      ).content,
      /Snapshot content/,
    );
    await f.host.bindings.BUCKET.put('link.png', new Uint8Array([137, 80, 78, 71]));
    f.db.sqlite
      .prepare('INSERT INTO uploaded_assets VALUES (?,?,?)')
      .run('link.png', f.w.id, 'owner');
    await f.req('owner', `/api/pages/${f.root.id}`, 'PUT', { cover: '/uploads/link.png' });
    assert.equal((await f.req('', '/uploads/link.png')).status, 200);
    await f.req('owner', f.endpoint, 'PUT', { access: 'restricted', permission: 'view' });
    assert.equal((await f.req('', link)).status, 404);
    assert.equal((await f.req('guest', `/api/pages/${f.root.id}`)).status, 403);
    assert.equal((await f.req('', '/uploads/link.png')).status, 404);
    assert.equal((await f.req('', `/api/public/${publication.publication.slug}`)).status, 200);
    await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'view' });
    await f.req('owner', `/api/hosting/pages/${f.root.id}/publication`, 'DELETE');
    assert.equal((await f.req('', link)).status, 200);
    assert.equal((await f.req('', `/api/public/${publication.publication.slug}`)).status, 404);
  } finally {
    f.close();
  }
});

test('signed anonymous link visitors can comment or edit only the shared page and cannot impersonate another visitor or access accounts', async () => {
  const f = await fixture();
  try {
    await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'view' });
    const response = await f.req('', `/api/link-pages/${f.root.id}`),
      cookie = response.headers.get('set-cookie')!.split(';')[0];
    assert.match(response.headers.get('set-cookie')!, /HttpOnly/);
    const first = (await response.json()) as { visitor: { id: string } };
    const visit = (
      path: string,
      method = 'GET',
      body?: unknown,
      credential = cookie,
      scope = f.root.id,
    ) =>
      f.host.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            cookie: credential,
            'X-Link-Page-Id': scope,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    assert.equal(
      (await visit(`/api/comments/${f.root.id}`, 'POST', { text: 'Denied viewer comment' })).status,
      403,
    );
    assert.equal(
      (await visit(`/api/pages/${f.root.id}/content`, 'PUT', { content: 'Denied viewer edit' }))
        .status,
      403,
    );
    for (const path of [
      '/api/pages',
      '/api/workspaces',
      '/api/auth/admin/overview',
      `/api/pages/${f.root.id}`,
      f.endpoint,
    ])
      assert.equal((await visit(path)).status, 401, path);
    assert.equal(((await (await visit('/api/auth/me')).json()) as { user: unknown }).user, null);
    await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'comment' });
    const commentResponse = await visit(`/api/comments/${f.root.id}`, 'POST', {
      text: 'Anonymous comment',
    });
    assert.equal(commentResponse.status, 200);
    const comment = (
      (await commentResponse.json()) as { comment: { id: string; authorId: string } }
    ).comment;
    assert.equal(comment.authorId, first.visitor.id);
    const another = await f.req('', `/api/link-pages/${f.root.id}`),
      otherCookie = another.headers.get('set-cookie')!.split(';')[0];
    const other = (await another.json()) as { visitor: { id: string } };
    assert.notEqual(first.visitor.id, other.visitor.id);
    assert.equal(
      (await visit(`/api/comments/${f.root.id}/${comment.id}`, 'DELETE', undefined, otherCookie))
        .status,
      403,
    );
    const forged = cookie.replace(first.visitor.id, other.visitor.id);
    assert.equal(
      (await visit(`/api/comments/${f.root.id}`, 'POST', { text: 'Forged identity' }, forged))
        .status,
      401,
    );
    assert.equal(
      (await visit(`/api/pages/${f.root.id}/content`, 'PUT', { content: 'Denied commenter edit' }))
        .status,
      403,
    );
    await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'edit' });
    assert.equal(
      (
        await visit(`/api/pages/${f.root.id}/content`, 'PUT', {
          content: 'Anonymous document edit',
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await visit(
          `/api/pages/${f.privatePage.id}/content`,
          'PUT',
          { content: 'Not shared' },
          cookie,
          f.privatePage.id,
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await visit(
          `/api/pages/${f.root.id}/content`,
          'PUT',
          { content: 'Wrong header' },
          cookie,
          f.privatePage.id,
        )
      ).status,
      401,
    );
    assert.equal((await visit(`/api/comments/${f.root.id}/${comment.id}`, 'DELETE')).status, 200);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get()?.n, 3);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get()?.n, 3);
    await f.req('owner', f.endpoint, 'PUT', { access: 'restricted', permission: 'view' });
    assert.equal(
      (await visit(`/api/pages/${f.root.id}/content`, 'PUT', { content: 'Revoked edit' })).status,
      401,
    );
    assert.equal((await visit(`/api/comments/${f.root.id}`)).status, 401);
  } finally {
    f.close();
  }
});
