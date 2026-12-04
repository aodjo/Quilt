import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { Hono } from 'hono';
import type { AppEnv, Comment, Workspace, Page, TrashListItem, TrashPreview } from '../../worker/src/types';
import { getSsoConfig } from '../../worker/src/db/config';
import { getUserByEmail, getUserByGoogleSub, getUserByUsername, updateUser } from '../../worker/src/db/users';
import { recordPageEditor } from '../../worker/src/db/page-editors';
import { restoreExpiredTrash } from '../../worker/src/db/trash';
import { listRecoverableTrash } from '../../worker/src/db/trash-retention';
import { recordWorkspaceActivity, type WorkspaceActivityKind } from '../../worker/src/db/workspace-activity';
import { resolveGoogleAccount } from '../../worker/src/lib/google-oauth';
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
  const signIn = async (id: string) => {
    cookies[id] = (await auth.request(`http://localhost/${id}`, undefined, host.bindings)).headers
      .get('set-cookie')!
      .split(';')[0];
  };
  for (const id of ['owner', 'guest', 'other']) await signIn(id);
  const req = (id: string, path: string, method = 'GET', body?: unknown, workspace?: string, linkPageId?: string) =>
    host.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          cookie: cookies[id] ?? '',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(workspace ? { 'X-Workspace-Id': workspace } : {}),
          ...(linkPageId ? { 'X-Link-Page-Id': linkPageId } : {}),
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
  const archiveAccess = async (actor: string) => {
    const feed = await req(actor, '/api/inbox?kind=access', 'GET', undefined, w.id);
    assert.equal(feed.status, 200);
    const { asOf } = await feed.json() as { asOf: string | null };
    assert.ok(asOf);
    assert.equal((await req(actor, '/api/inbox', 'PATCH', { action: 'archiveAll', kind: 'access', asOf }, w.id)).status, 200);
  };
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
    signIn,
    archiveAccess,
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
    const editPath = `/api/comments/${f.root.id}/${comment.id}`;
    const edit = { text: 'Edited anonymous comment', expectedText: 'Anonymous comment' };
    const edited = await visit(editPath, 'PATCH', edit);
    assert.equal(edited.status, 200, await edited.clone().text());
    assert.equal(((await edited.json()) as { comment: Comment }).comment.authorId, first.visitor.id);
    assert.equal((await visit(editPath, 'PATCH', edit)).status, 409);
    assert.equal((await visit(editPath, 'PATCH', edit, cookie, f.privatePage.id)).status, 401);
    const another = await f.req('', `/api/link-pages/${f.root.id}`),
      otherCookie = another.headers.get('set-cookie')!.split(';')[0];
    const other = (await another.json()) as { visitor: { id: string } };
    assert.notEqual(first.visitor.id, other.visitor.id);
    assert.equal((await visit(editPath, 'PATCH', edit, otherCookie)).status, 403);
    await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'view' });
    assert.equal((await visit(editPath, 'PATCH', { text: 'Denied after downgrade' })).status, 403);
    await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'comment' });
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

test('only authors may edit comments and replies without changing anchors, order or receipts', async () => {
  const f = await fixture();
  try {
    const path = `/api/comments/${f.root.id}`;
    const message = async (response: Response) => {
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment;
    };
    assert.equal((await f.grant('comment')).status, 200);
    assert.equal((await f.grant('comment', 'other@example.test')).status, 200);
    const root = await message(await f.req('guest', path, 'POST', {
      text: 'Original discussion', blockId: 'body', textAnchor: {
        ranges: [{ blockId: 'body', start: 0, end: 4, quote: 'Text' }],
      },
    }));
    const reply = await message(await f.req('owner', path, 'POST', { text: 'Original reply', parentId: root.id }));
    const rootPath = `${path}/${root.id}`;
    const replyPath = `${path}/${reply.id}`;
    const reacted = await message(await f.req('other', `${rootPath}/react`, 'PUT', { emoji: '👍' }));
    assert.equal((await f.req('other', `${path}/preferences`, 'PUT', { mode: 'all' })).status, 200);
    assert.equal((await f.req('other', `${rootPath}/read`, 'PUT', { commentIds: [root.id, reply.id] })).status, 200);
    const edit = (actor: string, target: string, text: unknown, expectedText?: unknown) =>
      f.req(actor, target, 'PATCH', { text, expectedText });

    assert.equal((await edit('guest', rootPath, '  \n\t ')).status, 400);
    assert.equal((await edit('guest', rootPath, { text: 'Not a string' })).status, 400);
    assert.equal((await edit('guest', rootPath, 'Valid new text', null)).status, 400);
    assert.equal((await edit('owner', rootPath, 'Owner cannot edit this')).status, 403);
    assert.equal((await edit('other', replyPath, 'Guest cannot edit this')).status, 403);
    assert.equal((await edit('guest', `${path}/missing`, 'Missing comment')).status, 404);
    assert.deepEqual(await message(await edit('guest', rootPath, root.text, root.text)), reacted);

    const competing = await Promise.all([
      edit('guest', rootPath, ' First edit ', root.text),
      edit('guest', rootPath, 'Second edit', root.text),
    ]);
    assert.deepEqual(competing.map(({ status }) => status).sort(), [200, 409]);
    const edited = await message(competing.find(({ status }) => status === 200)!);
    assert.equal(edited.text, competing[0].status === 200 ? ' First edit ' : 'Second edit');
    assert.ok(edited.editedAt !== undefined && edited.editedAt >= root.createdAt);
    assert.deepEqual(edited, { ...reacted, text: edited.text, editedAt: edited.editedAt });
    assert.deepEqual(await message(await edit('guest', rootPath, edited.text, edited.text)), edited);
    const editedReply = await message(await edit('owner', replyPath, 'Updated reply'));
    assert.ok(editedReply.editedAt !== undefined && editedReply.editedAt >= reply.createdAt);
    assert.deepEqual(editedReply, { ...reply, text: 'Updated reply', editedAt: editedReply.editedAt });

    const listed = await f.req('other', `${path}?readState=1`);
    assert.equal(listed.status, 200);
    assert.deepEqual(((await listed.json()) as { comments: Comment[] }).comments, [
      { ...edited, unread: false, muted: false }, { ...editedReply, unread: false },
    ]);
    assert.equal((await f.grant('view')).status, 200);
    assert.equal((await edit('guest', rootPath, 'Author no longer has comment access')).status, 403);

    const trash = await f.req('owner', `/api/pages/${f.root.id}`, 'DELETE');
    assert.equal(trash.status, 200);
    const archive = await f.req('owner', '/api/trash', 'GET', undefined, f.w.id);
    assert.equal(archive.status, 200);
    const { items } = await archive.json() as { items: Array<{ trashId: string; title: string }> };
    const archivedRoot = items.find(({ title }) => title === f.root.title);
    assert.ok(archivedRoot);
    assert.equal((await f.req('owner', `/api/trash/${archivedRoot.trashId}/restore`, 'POST')).status, 200);
    const restored = await f.req('owner', path);
    assert.equal(restored.status, 200);
    assert.deepEqual(((await restored.json()) as { comments: Comment[] }).comments, [edited, editedReply]);
  } finally {
    f.close();
  }
});

test('comment read receipts are private to each reader and mark only listed messages in a real thread', async () => {
  const f = await fixture();
  try {
    const path = `/api/comments/${f.root.id}`;
    const listPath = `${path}?readState=1`;
    const comment = async (response: Response) => {
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment;
    };
    const unread = async (response: Response) => {
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const { comments } = await response.json() as { comments: Comment[] };
      return Object.fromEntries(comments.map(({ id, unread }) => [id, unread]));
    };
    const root = await comment(await f.req('owner', path, 'POST', { text: 'Main discussion' }));
    const separate = await comment(await f.req('owner', path, 'POST', { text: 'Separate discussion' }));
    const elsewhere = await comment(await f.req('owner', `/api/comments/${f.privatePage.id}`, 'POST', { text: 'Other page' }));
    const readPath = `${path}/${root.id}/read`;
    assert.equal((await f.req('', listPath)).status, 401);
    assert.equal((await f.req('guest', listPath)).status, 403);
    assert.equal((await f.req('guest', readPath, 'PUT', { commentIds: [root.id] })).status, 403);
    assert.equal((await f.grant('view')).status, 200);
    assert.equal((await f.grant('comment', 'other@example.test')).status, 200);
    for (const user of ['guest', 'other'])
      assert.equal((await f.req(user, `${path}/preferences`, 'PUT', { mode: 'all' })).status, 200);
    const reply = await comment(await f.req('other', path, 'POST', { text: 'First reply', parentId: root.id }));
    assert.equal(Object.hasOwn(reply, 'unread'), false);
    assert.deepEqual(await unread(await f.req('guest', listPath)), {
      [root.id]: true, [separate.id]: true, [reply.id]: true,
    });
    assert.deepEqual(await unread(await f.req('other', listPath)), {
      [root.id]: true, [separate.id]: true, [reply.id]: false,
    });
    assert.deepEqual(await unread(await f.req('owner', listPath)), {
      [root.id]: false, [separate.id]: false, [reply.id]: true,
    });
    assert.ok(Object.values(await unread(await f.req('guest', path))).every((value) => value === undefined));

    const ownReadPath = `${path}/${separate.id}/read`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const manual = await f.req('owner', ownReadPath, 'DELETE');
      assert.equal(manual.status, 200, await manual.clone().text());
      assert.deepEqual(await manual.json(), { success: true });
    }
    assert.equal((await unread(await f.req('owner', listPath)))[separate.id], true);
    assert.equal((await f.req('owner', ownReadPath, 'PUT', { commentIds: [root.id] })).status, 200);
    assert.equal((await unread(await f.req('owner', listPath)))[separate.id], true);
    assert.equal((await f.req('owner', ownReadPath, 'PUT', { commentIds: [separate.id] })).status, 200);
    assert.equal((await f.req('owner', ownReadPath, 'PUT', { commentIds: [separate.id] })).status, 200);
    assert.equal((await unread(await f.req('owner', listPath)))[separate.id], false);
    assert.equal((await unread(await f.req('guest', listPath)))[separate.id], true);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM comment_read_receipts').get()?.n, 0);

    const lateReply = await comment(await f.req('other', path, 'POST', { text: 'Arrived later', parentId: reply.id }));
    const known = [root.id, reply.id, separate.id, elsewhere.id];
    assert.equal((await f.req('guest', `${path}/${reply.id}/read`, 'PUT', { commentIds: [reply.id] })).status, 404);
    assert.equal((await f.req('guest', `${path}/${reply.id}/read`, 'DELETE')).status, 404);
    assert.equal((await f.req('guest', `${path}/${elsewhere.id}/read`, 'PUT', { commentIds: known })).status, 404);
    for (const commentIds of ['invalid', [null], ['invalid id'], Array.from({ length: 257 }, () => root.id)]) {
      assert.equal((await f.req('guest', readPath, 'PUT', { commentIds })).status, 400);
    }
    for (const commentIds of [[], known, known, Array.from({ length: 256 }, () => root.id)]) {
      const mark = await f.req('guest', readPath, 'PUT', { commentIds });
      assert.equal(mark.status, 200, await mark.clone().text());
      assert.deepEqual(await mark.json(), { success: true });
    }
    assert.deepEqual(await unread(await f.req('guest', listPath)), {
      [root.id]: false, [separate.id]: true, [reply.id]: false, [lateReply.id]: true,
    });
    assert.equal((await comment(await f.req('owner', `${path}/${root.id}/resolve`, 'PUT'))).resolved, true);
    assert.equal((await f.req('guest', readPath, 'PUT', { commentIds: [lateReply.id] })).status, 200);
    assert.deepEqual(await unread(await f.req('guest', listPath)), {
      [root.id]: false, [separate.id]: true, [reply.id]: false, [lateReply.id]: false,
    });
    assert.equal((await unread(await f.req('other', listPath)))[root.id], true);

    assert.equal((await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'view' })).status, 200);
    const visitorCookie = async () => {
      const response = await f.req('', `/api/link-pages/${f.root.id}`);
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie')!.split(';')[0];
    };
    const first = await visitorCookie();
    const second = await visitorCookie();
    const visit = (cookie: string, endpoint: string, method = 'GET', header = f.root.id, body?: unknown) => f.host.fetch(
      new Request(`http://localhost${endpoint}`, {
        method, headers: { cookie, 'X-Link-Page-Id': header, 'Content-Type': 'application/json' },
        ...(method === 'PUT' && { body: JSON.stringify(body ?? { commentIds: [root.id, reply.id] }) }),
      }),
    );
    assert.equal((await unread(await visit(first, listPath)))[root.id], false);
    for (const cookie of [first, second])
      assert.equal((await visit(cookie, `${path}/preferences`, 'PUT', f.root.id, { mode: 'all' })).status, 200);
    assert.equal((await unread(await visit(first, listPath)))[root.id], true);
    assert.equal((await visit(first, readPath, 'PUT', f.privatePage.id)).status, 401);
    assert.equal((await visit(first, readPath, 'DELETE', f.privatePage.id)).status, 401);
    assert.equal((await visit(first, readPath, 'PUT')).status, 200);
    assert.deepEqual(await unread(await visit(first, listPath)), {
      [root.id]: false, [separate.id]: true, [reply.id]: false, [lateReply.id]: true,
    });
    assert.equal((await unread(await visit(second, listPath)))[root.id], true);
    assert.equal((await visit(first, readPath, 'DELETE')).status, 200);
    assert.equal((await unread(await visit(first, listPath)))[root.id], true);
    assert.equal((await unread(await f.req('guest', listPath)))[root.id], false);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM comment_unread_threads').get()?.n, 1);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { access: 'restricted', permission: 'view' })).status, 200);
    assert.equal((await visit(first, readPath, 'PUT')).status, 401);
    assert.equal((await visit(first, listPath)).status, 401);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM comment_read_receipts').get()?.n, 5);
    assert.equal((await f.req('owner', `${path}/${root.id}`, 'DELETE')).status, 200);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM comment_read_receipts').get()?.n, 0);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM comment_unread_threads').get()?.n, 0);
    assert.deepEqual(await unread(await f.req('guest', listPath)), { [separate.id]: true });
  } finally {
    f.close();
  }
});

test('comment notification preferences default to participating threads and exact username mentions', async () => {
  const f = await fixture();
  try {
    const path = `/api/comments/${f.root.id}`;
    const post = async (actor: string, text: string, parentId?: string) => {
      const response = await f.req(actor, path, 'POST', { text, parentId });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment.id;
    };
    const state = async (actor: string, target = path) => {
      const response = await f.req(actor, `${target}?readState=1`);
      assert.equal(response.status, 200, await response.clone().text());
      const { comments, notificationMode } = await response.json() as { comments: Comment[]; notificationMode: string };
      return { notificationMode, unread: Object.fromEntries(comments.map(({ id, unread }) => [id, unread])) };
    };
    const preference = async (mode: 'replies' | 'all') => {
      const updated = await f.req('guest', `${path}/preferences`, 'PUT', { mode });
      assert.equal(updated.status, 200, await updated.clone().text());
      assert.deepEqual(await updated.json(), { success: true, notificationMode: mode });
    };
    const readPreference = async (actor: string, target = path) => {
      const response = await f.req(actor, `${target}/preferences`);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json();
    };
    assert.equal((await f.req('guest', `${path}/preferences`)).status, 403);
    assert.equal((await f.req('guest', `${path}/preferences`, 'PUT', { mode: 'all' })).status, 403);
    assert.equal((await f.grant('view')).status, 200);
    assert.equal((await f.grant('comment', 'other@example.test')).status, 200);
    assert.deepEqual(await readPreference('guest'), { notificationMode: 'replies' });
    const plain = await post('owner', 'A general discussion');
    const thread = await post('owner', 'Question about a review');
    const mention = await post('other', 'For this review, @GuEsT, please take a look', thread);
    const partial = await post('owner', 'Check @guest-extension and email people@guest, no direct mention');
    assert.equal((await f.req('guest', `${path}/preferences`, 'PUT', { mode: 'invalid' })).status, 400);
    assert.deepEqual(await state('guest'), {
      notificationMode: 'replies', unread: { [plain]: false, [thread]: true, [mention]: true, [partial]: false },
    });
    assert.deepEqual(await state('other'), {
      notificationMode: 'replies', unread: { [plain]: false, [thread]: true, [mention]: false, [partial]: false },
    });
    await preference('all');
    assert.deepEqual(await readPreference('guest'), { notificationMode: 'all' });
    assert.deepEqual(await readPreference('other'), { notificationMode: 'replies' });
    assert.deepEqual(await readPreference('guest', `/api/comments/${f.child.id}`), { notificationMode: 'replies' });
    assert.deepEqual(await state('guest'), {
      notificationMode: 'all', unread: { [plain]: true, [thread]: true, [mention]: true, [partial]: true },
    });
    assert.equal((await state('guest', `/api/comments/${f.child.id}`)).notificationMode, 'replies');
    assert.equal((await state('other')).notificationMode, 'replies');
    assert.equal((await f.req('guest', `${path}/${plain}/read`, 'PUT', { commentIds: [plain] })).status, 200);
    await preference('replies');
    assert.equal((await state('guest')).unread[partial], false);
    await preference('all');
    assert.equal((await state('guest')).unread[plain], false);
    assert.equal((await state('guest')).unread[partial], true);
    await preference('replies');
    assert.equal((await f.grant('comment')).status, 200);
    const mine = await post('guest', 'I am participating in this discussion', partial);
    assert.equal((await state('guest')).unread[partial], true);
    assert.equal((await state('guest')).unread[mine], false);
    assert.equal(Object.hasOwn(await (await f.req('guest', path)).json() as Record<string, unknown>, 'notificationMode'), false);
  } finally {
    f.close();
  }
});

test('private thread mutes survive preference changes and resume only for a new reply or direct mention', async () => {
  const f = await fixture();
  try {
    const path = `/api/comments/${f.root.id}`;
    const post = async (actor: string, text: string, parentId?: string) => {
      const response = await f.req(actor, path, 'POST', { text, parentId });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment.id;
    };
    const mutePath = (id: string) => `${path}/${id}/mute`;
    const mute = (actor: string, id: string, muted: unknown) => f.req(actor, mutePath(id), 'PUT', { muted });
    const setMute = async (actor: string, id: string, muted: boolean) => {
      const response = await mute(actor, id, muted);
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(await response.json(), { success: true, muted });
    };
    const state = async (actor: string, readState = true) => {
      const response = await f.req(actor, readState ? `${path}?readState=1` : path);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comments: Comment[] }).comments;
    };
    const message = async (actor: string, id: string) => (await state(actor)).find((comment) => comment.id === id)!;
    const preference = async (mode: 'all' | 'replies') =>
      assert.equal((await f.req('guest', `${path}/preferences`, 'PUT', { mode })).status, 200);

    const root = await post('owner', 'Discussion');
    const outside = await post('owner', 'Unrelated discussion');
    assert.equal((await mute('guest', root, true)).status, 403);
    assert.equal((await f.grant('view')).status, 200);
    assert.equal((await f.grant('comment', 'other@example.test')).status, 200);
    const reply = await post('other', 'First reply', root);
    assert.equal((await message('guest', root)).muted, undefined);
    assert.equal((await mute('guest', root, true)).status, 403);
    await preference('all');
    assert.equal((await message('guest', root)).muted, false);
    assert.equal((await message('other', root)).muted, false);
    assert.equal((await mute('guest', reply, true)).status, 404);
    assert.equal((await mute('guest', root, 'true')).status, 400);
    await setMute('guest', root, true);
    await setMute('guest', root, true);
    assert.equal((await message('guest', root)).unread, true);
    assert.equal((await message('guest', reply)).muted, undefined);
    assert.equal((await message('other', root)).muted, false);
    assert.ok((await state('guest', false)).every((row) => !Object.hasOwn(row, 'muted')));
    await setMute('other', root, true);
    await setMute('guest', outside, true);
    const markRead = () => f.req('guest', `${path}/${root}/read`, 'PUT', { commentIds: [root, reply] });
    assert.equal((await markRead()).status, 200);
    assert.equal((await message('guest', root)).unread, false);
    assert.equal((await f.req('guest', `${path}/${root}/read`, 'DELETE')).status, 200);
    assert.equal((await message('guest', root)).unread, true);
    assert.equal((await markRead()).status, 200);
    assert.equal((await message('guest', root)).muted, true);

    await preference('replies');
    assert.equal((await message('guest', outside)).muted, undefined);
    assert.equal((await mute('guest', outside, false)).status, 403);
    await preference('all');
    assert.equal((await message('guest', outside)).muted, true);
    const editedReply = await f.req('other', `${path}/${reply}`, 'PATCH', { text: 'Edited mention @guest' });
    assert.equal(editedReply.status, 200);
    await post('owner', 'Partial mentions @guest-extra and person@guest', reply);
    await post('owner', 'Mention @guest in a different thread');
    assert.equal((await f.req('owner', path, 'POST', { text: '@guest', parentId: 'missing' })).status, 404);
    assert.equal((await message('guest', root)).muted, true);
    assert.equal((await message('other', root)).muted, true);
    await post('other', 'Nested reply from the muted author', reply);
    assert.equal((await message('other', root)).muted, false);
    assert.equal((await message('guest', root)).muted, true);
    assert.equal((await message('guest', root)).unread, false);

    assert.equal((await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'comment' })).status, 200);
    const session = await f.req('', `/api/link-pages/${f.root.id}`);
    const cookie = session.headers.get('set-cookie')!.split(';')[0];
    const visit = (url: string, method = 'GET', body?: unknown) => f.host.fetch(new Request(`http://localhost${url}`, {
      method, headers: { cookie, 'X-Link-Page-Id': f.root.id, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    assert.equal((await visit(`${path}/preferences`, 'PUT', { mode: 'all' })).status, 200);
    const anonymousState = await visit(`${path}?readState=1`);
    assert.equal(anonymousState.status, 200);
    assert.ok(((await anonymousState.json()) as { comments: Comment[] }).comments.every((row) => !Object.hasOwn(row, 'muted')));
    assert.equal((await visit(mutePath(root), 'PUT', { muted: true })).status, 401);
    assert.equal((await visit(path, 'POST', { text: 'For @GuEsT, please review', parentId: reply })).status, 200);
    assert.equal((await message('guest', root)).muted, false);
    assert.equal((await message('guest', root)).unread, false);
    assert.equal((await message('guest', outside)).muted, true);
    await setMute('guest', outside, false);
    await setMute('guest', outside, false);
    assert.equal((await message('guest', outside)).muted, false);
    await setMute('other', root, true);
    assert.equal((await f.req('owner', `${path}/${root}`, 'DELETE')).status, 200);
    assert.equal((await mute('other', root, false)).status, 404);
    assert.equal(f.db.sqlite.prepare('SELECT COUNT(*) AS count FROM comment_thread_mutes WHERE comment_id=?').get(root)?.count, 0);

    const asSignedViewer = (endpoint: string, method = 'GET', body?: unknown) =>
      f.req('guest', endpoint, method, body, undefined, f.root.id);
    assert.equal((await f.req('owner', `${f.endpoint}/people/guest`, 'DELETE')).status, 200);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { access: 'restricted', permission: 'view' })).status, 200);
    assert.equal((await asSignedViewer(`${path}?readState=1`)).status, 403);
    assert.equal((await f.req('owner', f.endpoint, 'PUT', { access: 'link', permission: 'view' })).status, 200);
    assert.equal((await asSignedViewer(path, 'POST', { text: 'Read-only link viewer' })).status, 403);
    assert.equal((await asSignedViewer(`${path}/preferences`, 'PUT', { mode: 'replies' })).status, 200);
    assert.equal((await asSignedViewer(mutePath(outside), 'PUT', { muted: true })).status, 403);
    assert.equal((await asSignedViewer(`${path}/preferences`, 'PUT', { mode: 'all' })).status, 200);
    assert.equal((await asSignedViewer(mutePath(outside), 'PUT', { muted: true })).status, 200);
    const linkState = await asSignedViewer(`${path}?readState=1`);
    assert.equal(linkState.status, 200);
    assert.equal(((await linkState.json()) as { comments: Comment[] }).comments.find(({ id }) => id === outside)?.muted, true);
  } finally {
    f.close();
  }
});

test('comment inbox delivers real comments with private read/archive and rechecks page access', async () => {
  const f = await fixture();
  try {
    type Item = {
      id: string; pageId: string; pageTitle: string; rootId: string; commentId: string; authorName: string;
      text: string; createdAt: number; read: boolean; archived: boolean; kind: 'mention' | 'reply' | 'comment';
    };
    type Feed = { items: Item[]; unreadCount: number; nextCursor: string | null; asOf?: string | null };
    const path = `/api/comments/${f.root.id}`;
    const inbox = (actor: string, query = '', workspaceId = f.w.id) =>
      f.req(actor, `/api/inbox${query}`, 'GET', undefined, workspaceId);
    const feed = async (actor: string, query = '', workspaceId = f.w.id): Promise<Feed> => {
      const response = await inbox(actor, query, workspaceId);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      return response.json() as Promise<Feed>;
    };
    const post = async (actor: string, text: string, parentId?: string, pageId = f.root.id) => {
      const response = await f.req(actor, `/api/comments/${pageId}`, 'POST', { text, parentId });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment;
    };
    const patch = (actor: string, id: string, changes: unknown, workspaceId = f.w.id) =>
      f.req(actor, `/api/inbox/${id}`, 'PATCH', changes, workspaceId);
    const bulk = (actor: string, changes: unknown, workspaceId = f.w.id) =>
      f.req(actor, '/api/inbox', 'PATCH', changes, workspaceId);
    const item = async (actor: string, commentId: string) => (await feed(actor)).items.find((notice) => notice.commentId === commentId);
    const mute = (actor: string, id: string) => f.req(actor, `${path}/${id}/mute`, 'PUT', { muted: true });
    const grantPrivate = (permission: 'view' | 'comment') => f.req('owner', `/api/pages/${f.privatePage.id}/sharing/people`, 'POST', {
      email: 'guest@example.test', permission,
    });

    assert.equal((await f.req('', '/api/inbox')).status, 401);
    assert.equal((await f.req('owner', '/api/inbox')).status, 400);
    assert.equal((await inbox('guest')).status, 403);
    assert.equal((await f.grant('comment')).status, 200);
    assert.equal((await f.grant('comment', 'other@example.test')).status, 200);
    await f.archiveAccess('guest');
    await f.archiveAccess('other');
    assert.equal((await inbox('guest', '?status=invalid')).status, 400);
    assert.equal((await inbox('guest', '?kind=invalid')).status, 400);
    assert.equal((await inbox('guest', '?cursor=invalid')).status, 400);
    assert.equal((await bulk('guest', { action: 'archiveAll' })).status, 400);
    assert.equal((await bulk('guest', { action: 'archiveAll', status: 'archived', asOf: null })).status, 400);
    assert.deepEqual(await (await bulk('guest', { action: 'archiveAll', asOf: null })).json(), { success: true, updated: 0 });
    f.db.sqlite.prepare(`
      INSERT INTO comments (page_id, comment_id, text, author_id, author_name, created_at)
      VALUES (?, 'legacy-inbox-root', ?, 'owner', 'owner', 1)
    `).run(f.root.id, 'Historical @@other and email someone@other; later exact mention @GuEsT, then @guest-not-this');
    assert.deepEqual(await feed('guest'), { items: [], unreadCount: 0, nextCursor: null, asOf: null });
    const replyLegacy = await post('owner', 'The old mention now follows this new message', 'legacy-inbox-root');
    assert.equal((await item('guest', replyLegacy.id))?.kind, 'reply');
    assert.equal(await item('guest', 'legacy-inbox-root'), undefined);
    assert.equal(await item('other', replyLegacy.id), undefined);

    const root = await post('owner', 'Review @guest, @guest and person@other');
    const mention = await item('guest', root.id);
    assert.ok(mention);
    assert.deepEqual(mention, {
      id: mention.id, pageId: f.root.id, pageTitle: f.root.title, rootId: root.id, commentId: root.id,
      authorName: 'owner', text: root.text, createdAt: root.createdAt, read: false, archived: false, kind: 'mention',
    });
    assert.equal(await item('other', root.id), undefined);
    assert.equal(await item('owner', root.id), undefined);
    const participation = await post('other', 'I participated', root.id);
    assert.equal((await item('owner', participation.id))?.kind, 'reply');
    assert.equal((await item('guest', participation.id))?.kind, 'reply');
    assert.equal(await item('other', participation.id), undefined);
    assert.equal((await f.req('other', `${path}/preferences`, 'PUT', { mode: 'all' })).status, 200);
    const ordinary = await post('owner', 'Ordinary page discussion');
    assert.equal((await item('other', ordinary.id))?.kind, 'comment');
    assert.ok((await feed('other', '?kind=discussion')).items.some(({ commentId }) => commentId === ordinary.id));
    assert.equal(await item('guest', ordinary.id), undefined);
    assert.equal((await mute('guest', root.id)).status, 200);
    const muted = await post('owner', 'No direct @guest-suffix while muted', participation.id);
    assert.equal(await item('guest', muted.id), undefined);
    const direct = await post('other', 'Resumes for @GuEsT, now', participation.id);
    assert.equal((await item('guest', direct.id))?.kind, 'mention');
    assert.equal((await item('guest', direct.id))?.rootId, root.id);
    const resumed = await post('owner', 'Replies resume', direct.id);
    assert.equal((await item('guest', resumed.id))?.kind, 'reply');
    const discussions = await feed('guest', '?kind=discussion');
    const mentions = await feed('guest', '?kind=mention');
    assert.deepEqual(new Set(discussions.items.map(({ commentId }) => commentId)), new Set([replyLegacy.id, participation.id, resumed.id]));
    assert.deepEqual(new Set(mentions.items.map(({ commentId }) => commentId)), new Set([root.id, direct.id]));
    assert.equal(mentions.asOf, mentions.items.find(({ commentId }) => commentId === direct.id)?.id);
    assert.equal(mentions.unreadCount, discussions.unreadCount);
    assert.equal((await bulk('other', { action: 'archiveAll', kind: 'mention', asOf: mentions.asOf })).status, 409);

    assert.equal((await patch('other', mention.id, { read: true })).status, 404);
    assert.equal((await patch('guest', mention.id, { read: 'true' })).status, 400);
    const unread = (await feed('guest')).unreadCount;
    assert.deepEqual(await feed('guest', '?summary=1'), { items: [], unreadCount: unread, nextCursor: null });
    assert.equal((await patch('guest', mention.id, { read: true })).status, 200);
    assert.equal((await patch('guest', mention.id, { read: true })).status, 200);
    assert.equal((await feed('guest', '?status=unread')).unreadCount, unread - 1);
    assert.equal((await item('guest', root.id))?.read, true);
    assert.equal((await patch('guest', mention.id, { archived: true })).status, 200);
    assert.equal(await item('guest', root.id), undefined);
    assert.equal((await feed('guest', '?status=archived&kind=mention')).items[0]?.id, mention.id);
    assert.equal((await patch('guest', mention.id, { read: false, archived: true })).status, 200);
    assert.equal((await feed('guest', '?status=archived&kind=mention')).items[0]?.read, false);
    assert.equal((await patch('guest', mention.id, { read: false })).status, 200);
    assert.equal((await item('guest', root.id))?.archived, false);
    assert.equal((await item('guest', root.id))?.read, false);

    const workspace = await f.req('guest', '/api/workspaces', 'POST', { name: 'Guest workspace' });
    assert.equal(workspace.status, 201);
    const { workspace: otherWorkspace } = await workspace.json() as { workspace: Workspace };
    assert.deepEqual(await feed('guest', '', otherWorkspace.id), { items: [], unreadCount: 0, nextCursor: null, asOf: null });
    assert.equal((await patch('guest', mention.id, { archived: true }, otherWorkspace.id)).status, 404);
    assert.equal((await bulk('guest', { action: 'archiveAll', asOf: mentions.asOf }, otherWorkspace.id)).status, 409);

    const privateSharing = `/api/pages/${f.privatePage.id}/sharing`;
    assert.equal((await f.req('owner', privateSharing, 'PUT', { access: 'link', permission: 'view' })).status, 200);
    const unlisted = await post('owner', 'An unlisted mention for @guest', undefined, f.privatePage.id);
    assert.equal(await item('guest', unlisted.id), undefined);
    assert.equal((await grantPrivate('view')).status, 200);
    assert.equal(await item('guest', unlisted.id), undefined);
    const visible = await post('owner', 'A newly shared mention for @guest', undefined, f.privatePage.id);
    const visibleNotice = await item('guest', visible.id);
    assert.ok(visibleNotice);
    assert.equal((await feed('guest', '?kind=mention')).asOf, visibleNotice.id);
    const visibleAnchor = await post('owner', 'An accessible anchor for @guest');
    const beforeRevoked = await feed('guest', '?kind=mention');
    assert.equal(beforeRevoked.asOf, (await item('guest', visibleAnchor.id))?.id);
    assert.equal((await f.req('owner', `${privateSharing}/people/guest`, 'DELETE')).status, 200);
    assert.equal(await item('guest', visible.id), undefined);
    assert.equal((await patch('guest', visibleNotice.id, { read: true })).status, 404);
    assert.equal((await bulk('guest', { action: 'archiveAll', kind: 'mention', asOf: visibleNotice.id })).status, 409);

    const filteredBulk = await bulk('guest', { action: 'archiveAll', kind: 'mention', asOf: beforeRevoked.asOf });
    assert.equal(filteredBulk.status, 200, await filteredBulk.clone().text());
    assert.deepEqual(await filteredBulk.json(), { success: true, updated: beforeRevoked.items.length - 1 });
    assert.deepEqual(await (await bulk('guest', { action: 'archiveAll', kind: 'mention', asOf: beforeRevoked.asOf })).json(), { success: true, updated: 0 });
    const archivedMentions = await feed('guest', '?status=archived&kind=mention');
    assert.equal(archivedMentions.asOf, null);
    assert.equal(archivedMentions.items.find(({ id }) => id === mention.id)?.read, false);
    assert.deepEqual((await feed('guest')).items, discussions.items);
    assert.equal((await grantPrivate('view')).status, 200);
    assert.equal((await item('guest', visible.id))?.archived, false);

    assert.equal((await f.req('owner', `${path}/${root.id}`, 'DELETE')).status, 200);
    assert.ok((await feed('guest')).items.every((notice) => notice.rootId !== root.id));
    assert.equal((await patch('guest', mention.id, { read: true })).status, 404);
  } finally {
    f.close();
  }
});

test('comment inbox paginates real events with a stable keyset cursor', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.grant('view')).status, 200);
    await f.archiveAccess('guest');
    const path = `/api/comments/${f.root.id}`;
    assert.equal((await f.req('guest', `${path}/preferences`, 'PUT', { mode: 'all' })).status, 200);
    const post = (text: string) => f.req('owner', path, 'POST', { text });
    for (let index = 0; index < 52; index++) assert.equal((await post(`Discussion ${index}`)).status, 200);
    const feed = async (cursor?: string) => {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
      const response = await f.req('guest', `/api/inbox${query}`, 'GET', undefined, f.w.id);
      assert.equal(response.status, 200);
      return response.json() as Promise<{
        items: Array<{ id: string; commentId: string; createdAt: number; read: boolean }>;
        unreadCount: number; nextCursor: string | null; asOf: string | null;
      }>;
    };
    const first = await feed();
    assert.equal(first.items.length, 50);
    assert.equal(first.unreadCount, 52);
    assert.ok(first.nextCursor);
    assert.ok(first.asOf);
    const later = await post('A new comment after page one');
    assert.equal(later.status, 200);
    const { comment: lateComment } = await later.json() as { comment: Comment };
    const second = await feed(first.nextCursor);
    assert.equal(second.items.length, 2);
    assert.equal(second.unreadCount, 53);
    assert.equal(second.nextCursor, null);
    const items = [...first.items, ...second.items];
    assert.equal(new Set(items.map(({ id }) => id)).size, 52);
    assert.deepEqual(items, [...items].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)));

    f.db.sqlite.prepare('UPDATE comment_inbox SET created_at=? WHERE page_id=? AND comment_id=?')
      .run(first.items[0]!.createdAt, f.root.id, lateComment.id);
    const bulk = (action: string, asOf: string | null, status: 'active' | 'unread' = 'active') =>
      f.req('guest', '/api/inbox', 'PATCH', { action, kind: 'discussion', asOf, status }, f.w.id);
    const read = await bulk('markAllRead', first.asOf);
    assert.equal(read.status, 200, await read.clone().text());
    assert.deepEqual(await read.json(), { success: true, updated: 52 });
    const beforeArchive = await feed();
    assert.equal(beforeArchive.unreadCount, 1);
    assert.deepEqual(await (await bulk('archiveRead', beforeArchive.asOf, 'unread')).json(), { success: true, updated: 0 });
    assert.deepEqual(await (await bulk('archiveRead', first.asOf)).json(), { success: true, updated: 52 });
    const remaining = await feed();
    assert.deepEqual(remaining.items.map(({ commentId, read }) => ({ commentId, read })), [{ commentId: lateComment.id, read: false }]);
    assert.ok(remaining.asOf);
    assert.equal((await post('A newer notification after another snapshot')).status, 200);
    assert.equal((await f.req('owner', `${path}/${lateComment.id}`, 'DELETE')).status, 200);
    assert.equal((await bulk('archiveAll', remaining.asOf)).status, 409);
    assert.equal((await feed()).unreadCount, 1);
  } finally {
    f.close();
  }
});

test('reaction inbox notifies the exact comment author and follows each live reaction independently', async () => {
  const f = await fixture();
  try {
    type Item = {
      id: string; pageId: string; pageTitle: string; rootId: string; commentId: string; authorName: string;
      text: string; createdAt: number; read: boolean; archived: boolean; kind: string; emoji?: string;
    };
    const path = `/api/comments/${f.root.id}`;
    const message = async (response: Response) => {
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment;
    };
    const inbox = async (actor: string, query = '') => {
      const response = await f.req(actor, `/api/inbox${query}`, 'GET', undefined, f.w.id);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json() as Promise<{ items: Item[]; unreadCount: number; asOf: string | null }>;
    };
    const react = (actor: string, comment: Comment, emoji: string) =>
      f.req(actor, `/api/comments/${comment.pageId}/${comment.id}/react`, 'PUT', { emoji });
    const post = async (actor: string, text: string, parentId?: string, targetPath = path) =>
      message(await f.req(actor, targetPath, 'POST', { text, parentId }));
    const pick = (items: Item[], actor: string, emoji: string) => items.find((item) => item.authorName === actor && item.emoji === emoji);

    assert.equal((await f.grant('comment')).status, 200);
    assert.equal((await f.grant('comment', 'other@example.test')).status, 200);
    await f.archiveAccess('guest');
    await f.archiveAccess('other');
    const root = await post('owner', 'Comment from the owner');
    const target = await post('guest', 'Reply written by a page guest', root.id);
    assert.equal((await f.req('guest', `${path}/${root.id}/mute`, 'PUT', { muted: true })).status, 200);
    assert.equal((await message(await react('guest', target, '👎'))).reactions[0]?.userId, 'guest');
    assert.equal((await inbox('guest')).unreadCount, 0);
    await message(await react('owner', target, '👍'));
    await message(await react('owner', target, '❤️'));
    await message(await react('other', target, '👍'));
    const received = await inbox('guest', '?kind=discussion');
    assert.equal(received.unreadCount, 3);
    assert.equal(received.items.length, 3);
    assert.ok(received.items.every((item) => item.pageId === f.root.id && item.pageTitle === f.root.title &&
      item.rootId === root.id && item.commentId === target.id && item.text === target.text && item.kind === 'reaction' &&
      !item.read && !item.archived && Number.isSafeInteger(item.createdAt)));
    assert.deepEqual((await inbox('guest', '?kind=mention')).items, []);
    assert.ok((await inbox('owner')).items.every(({ kind }) => kind !== 'reaction'));
    assert.deepEqual((await inbox('other')).items, []);

    const ownerThumb = pick(received.items, 'owner', '👍');
    const otherThumb = pick(received.items, 'other', '👍');
    assert.ok(ownerThumb && otherThumb);
    assert.notEqual(ownerThumb.id, otherThumb.id);
    assert.equal((await f.req('guest', `/api/inbox/${ownerThumb.id}`, 'PATCH', { read: true, archived: true }, f.w.id)).status, 200);
    assert.equal(pick((await inbox('guest', '?status=archived&kind=discussion')).items, 'owner', '👍')?.read, true);
    await message(await react('owner', target, '👍'));
    assert.equal(pick((await inbox('guest', '?status=archived&kind=discussion')).items, 'owner', '👍'), undefined);
    assert.equal(pick((await inbox('guest')).items, 'other', '👍')?.id, otherThumb.id);
    assert.ok(pick((await inbox('guest')).items, 'owner', '❤️'));
    await message(await react('owner', target, '👍'));
    const fresh = pick((await inbox('guest')).items, 'owner', '👍');
    assert.ok(fresh);
    assert.notEqual(fresh.id, ownerThumb.id);
    assert.equal(fresh.read, false);
    assert.equal((await f.req('guest', '/api/inbox', 'PATCH', { action: 'archiveAll', asOf: ownerThumb.id }, f.w.id)).status, 409);

    const racing = await Promise.all([react('owner', target, '🥳'), react('owner', target, '🥳')]);
    for (const response of racing) assert.equal(response.status, 200);
    assert.equal((await inbox('guest')).items.some(({ emoji }) => emoji === '🥳'), false);
    const updated = await message(await f.req('guest', `${path}/${target.id}`, 'PATCH', { text: 'Edited reaction target' }));
    assert.equal(updated.reactions.some(({ emoji }) => emoji === '🥳'), false);
    assert.ok((await inbox('guest')).items.every(({ text }) => text === updated.text));

    const privatePath = `/api/comments/${f.privatePage.id}`;
    const sharing = `/api/pages/${f.privatePage.id}/sharing`;
    assert.equal((await f.req('owner', sharing, 'PUT', { access: 'link', permission: 'comment' })).status, 200);
    const unlistedTarget = await post('guest', 'Guest comment with link-only access', undefined, privatePath);
    await message(await react('owner', unlistedTarget, '👍'));
    assert.equal((await inbox('guest', '?kind=discussion')).items.some(({ pageId }) => pageId === f.privatePage.id), false);
    assert.equal((await f.req('owner', sharing, 'PUT', { access: 'restricted', permission: 'view' })).status, 200);
    await message(await react('owner', unlistedTarget, '❤️'));
    assert.equal((await f.req('owner', `${sharing}/people`, 'POST', { email: 'guest@example.test', permission: 'view' })).status, 200);
    assert.equal((await inbox('guest', '?kind=discussion')).items.some(({ pageId }) => pageId === f.privatePage.id), false);
    await message(await react('owner', unlistedTarget, '👍'));
    await message(await react('owner', unlistedTarget, '👍'));
    assert.equal((await inbox('guest', '?kind=discussion')).items.filter(({ pageId }) => pageId === f.privatePage.id).length, 1);
    assert.equal((await f.req('owner', `${sharing}/people/guest`, 'DELETE')).status, 200);
    assert.equal((await inbox('guest')).items.some(({ pageId }) => pageId === f.privatePage.id), false);
  } finally {
    f.close();
  }
});

test('Access Inbox follows the direct grant and preserves the original sender and optional note', async () => {
  const f = await fixture();
  try {
    type Item = {
      id: string; pageId: string; pageTitle: string; authorName: string; createdAt: number; kind: string;
      rootId: string | null; commentId: string | null; text: string | null; read: boolean; archived: boolean;
    };
    const inbox = async (actor: string, kind = 'access', status = 'active') => {
      const response = await f.req(actor, `/api/inbox?kind=${kind}&status=${status}`, 'GET', undefined, f.w.id);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json() as Promise<{ items: Item[]; unreadCount: number }>;
    };
    const share = (actor: string, email: string, permission: string, message?: unknown, pageId = f.root.id) =>
      f.req(actor, `/api/pages/${pageId}/sharing/people`, 'POST', { email, permission, message });
    const patch = (actor: string, id: string, body: unknown) => f.req(actor, `/api/inbox/${id}`, 'PATCH', body, f.w.id);
    const inviteEmail = 'new-invitee@example.test';
    const shareNote = 'Please review the page.';

    assert.equal((await share('owner', inviteEmail, 'view', 42)).status, 400);
    assert.equal((await share('owner', inviteEmail, 'view', 'x'.repeat(1001))).status, 400);
    assert.equal(await getUserByEmail(f.db.binding(), inviteEmail), null);
    assert.equal((await share('guest', 'other@example.test', 'view')).status, 403);
    const firstShares = await Promise.all([
      share('owner', 'guest@example.test', 'view', `  ${shareNote}  `),
      share('owner', 'guest@example.test', 'view', `  ${shareNote}  `),
    ]);
    for (const response of firstShares) assert.equal(response.status, 200, await response.clone().text());
    const first = await inbox('guest');
    assert.equal(first.unreadCount, 1);
    assert.equal(first.items.length, 1);
    const notice = first.items[0]!;
    assert.deepEqual(notice, {
      id: notice.id, pageId: f.root.id, pageTitle: f.root.title, authorName: 'Owner', createdAt: notice.createdAt,
      kind: 'pageShare', rootId: null, commentId: null, text: shareNote, read: false, archived: false,
    });
    assert.ok(Number.isSafeInteger(notice.createdAt));
    assert.deepEqual((await inbox('owner')).items, []);
    assert.deepEqual((await inbox('guest', 'discussion')).items, []);
    assert.deepEqual((await inbox('guest', 'mention')).items, []);

    const commentsPath = `/api/comments/${f.root.id}`;
    assert.equal((await f.req('owner', commentsPath, 'POST', { text: 'A separate mention for @guest' })).status, 200);
    assert.equal((await inbox('guest', 'mention')).items[0]?.kind, 'mention');
    assert.equal((await inbox('guest')).unreadCount, 2);
    assert.equal((await patch('guest', notice.id, { read: true, archived: true })).status, 200);
    assert.equal((await share('owner', 'other@example.test', 'full')).status, 200);
    assert.equal((await patch('other', notice.id, { read: false })).status, 404);
    assert.equal((await share('other', 'guest@example.test', 'edit', 'Replacement is ignored')).status, 200);
    assert.equal((await f.req('owner', `${f.endpoint}/people/guest`, 'PUT', { permission: 'comment' })).status, 200);
    assert.deepEqual((await inbox('guest', 'access', 'archived')).items, [{ ...notice, read: true, archived: true }]);
    assert.deepEqual((await inbox('guest')).items, []);
    const stored = f.db.sqlite.prepare(`
      SELECT g.granted_by, g.permission, i.share_actor_id, i.share_message
      FROM page_permissions g JOIN comment_inbox i ON i.page_id = g.page_id AND i.share_recipient_id = g.user_id
      WHERE g.page_id = ? AND g.user_id = 'guest'
    `).get(f.root.id);
    assert.deepEqual({ ...stored }, { granted_by: 'other', permission: 'comment', share_actor_id: 'owner', share_message: shareNote });

    assert.equal((await share('owner', 'guest@example.test', 'view', '  ', f.child.id)).status, 200);
    assert.equal((await inbox('guest')).items.find(({ pageId }) => pageId === f.child.id)?.text, null);
    assert.equal((await f.req('owner', `${f.endpoint}/people/guest`, 'DELETE')).status, 200);
    assert.ok((await inbox('guest', 'access', 'archived')).items.every(({ id }) => id !== notice.id));
    assert.equal((await patch('guest', notice.id, { read: false })).status, 404);
    assert.equal((await share('other', 'guest@example.test', 'view', 'Shared again')).status, 200);
    const regrant = (await inbox('guest')).items.find(({ pageId }) => pageId === f.root.id);
    assert.ok(regrant);
    assert.notEqual(regrant.id, notice.id);
    assert.deepEqual([regrant.authorName, regrant.text, regrant.read, regrant.archived], ['Other', 'Shared again', false, false]);

    assert.equal((await share('owner', inviteEmail, 'view', 'Note for the new guest', f.privatePage.id)).status, 200);
    const db = f.db.binding();
    const stub = await getUserByEmail(db, inviteEmail);
    assert.ok(stub && !stub.emailVerified && stub.googleSub === null);
    assert.ok((await inbox('guest')).items.every(({ pageId, text }) => pageId !== f.privatePage.id && text !== 'Note for the new guest'));
    assert.equal((await f.req('', '/api/inbox?kind=access', 'GET', undefined, f.w.id)).status, 401);
    const resolve = async (emailVerified: boolean) => resolveGoogleAccount({
      sub: 'verified-invitee', email: inviteEmail, emailVerified, name: 'New Guest', picture: '', hd: null,
    }, await getSsoConfig(db), '', {
      byGoogleSub: (sub) => getUserByGoogleSub(db, sub),
      byEmail: (email) => getUserByEmail(db, email),
      usernameTaken: async (name) => Boolean(await getUserByUsername(db, name)),
    });
    assert.deepEqual(await resolve(false), { kind: 'rejected', reason: 'no_verified_email' });
    const verified = await resolve(true);
    assert.ok(verified.kind === 'existing' && verified.link && verified.user.id === stub.id);
    await updateUser(db, stub.id, { googleSub: 'verified-invitee', emailVerified: true });
    await f.signIn(stub.id);
    const claimed = await inbox(stub.id);
    assert.equal(claimed.items.length, 1);
    assert.deepEqual([claimed.items[0]?.pageId, claimed.items[0]?.text], [f.privatePage.id, 'Note for the new guest']);
    assert.equal((await f.req('owner', `/api/pages/${f.privatePage.id}`, 'DELETE')).status, 200);
    assert.equal(f.db.sqlite.prepare('SELECT 1 FROM comment_inbox WHERE id = ?').get(claimed.items[0]!.id), undefined);
  } finally {
    f.close();
  }
});

test('page access requests are private, duplicate-safe and grant permissions only through current sharing authority', async () => {
  const f = await fixture();
  try {
    type AccessStatus = { status: string; requestId: string | null };
    type AccessNotice = {
      id: string; kind: string; pageId: string; pageTitle: string; authorName: string; text: string | null;
      rootId: string | null; commentId: string | null; read: boolean; requestId?: string; requestStatus?: string;
    };
    const newWorkspace = await f.req('guest', '/api/workspaces', 'POST', { name: 'Requester workspace' });
    assert.equal(newWorkspace.status, 201);
    const { workspace } = await newWorkspace.json() as { workspace: Workspace };
    const requestPath = (pageId: string) => `/api/pages/${pageId}/access-request`;
    const requesterPath = requestPath(f.root.id);
    const requestStatus = async (actor: string, pageId = f.root.id, selected = workspace.id) => {
      const response = await f.req(actor, requestPath(pageId), 'GET', undefined, selected);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      return response.json() as Promise<AccessStatus>;
    };
    const submit = async (pageId: string, body: unknown, selected = workspace.id) => {
      const response = await f.req('guest', requestPath(pageId), 'POST', body, selected);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json() as Promise<AccessStatus>;
    };
    const decisions = (actor: string, id: string, decision: string, permission?: string) =>
      f.req(actor, `/api/access-requests/${id}`, 'PATCH', { decision, permission }, f.w.id);
    const inbox = async (actor: string, kind = 'access') => {
      const response = await f.req(actor, `/api/inbox?kind=${kind}`, 'GET', undefined, f.w.id);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { items: AccessNotice[] }).items;
    };

    assert.equal((await f.req('guest', `/api/pages/${f.root.id}`, 'GET', undefined, workspace.id)).status, 403);
    assert.equal((await f.req('guest', '/api/inbox', 'GET', undefined, f.w.id)).status, 403);
    assert.equal((await f.req('', requesterPath)).status, 401);
    assert.equal((await f.req('', requesterPath, 'POST', {})).status, 401);
    assert.equal((await f.req('guest', requestPath('missing'))).status, 404);
    assert.deepEqual(await requestStatus('guest'), { status: 'available', requestId: null });
    assert.deepEqual(await requestStatus('guest', f.root.id, f.w.id), { status: 'available', requestId: null });
    assert.deepEqual(await requestStatus('guest', f.root.id, 'stale-workspace'), { status: 'available', requestId: null });
    assert.deepEqual(await requestStatus('owner', f.root.id, f.w.id), { status: 'accessible', requestId: null });
    assert.equal((await f.req('guest', requesterPath, 'POST', null, workspace.id)).status, 400);
    assert.equal((await f.req('guest', requesterPath, 'POST', [], workspace.id)).status, 400);
    assert.equal((await f.req('guest', requesterPath, 'POST', { message: 'x'.repeat(1001) }, workspace.id)).status, 400);
    assert.ok(!(await inbox('owner')).length);

    const note = 'I am reviewing this work.';
    const requested = await submit(f.root.id, { message: `  ${note}  ` });
    assert.equal(requested.status, 'pending');
    assert.ok(requested.requestId);
    assert.deepEqual(await submit(f.root.id, { message: 'Replacement ignored' }), requested);
    assert.deepEqual(await requestStatus('guest'), requested);
    assert.deepEqual(await requestStatus('other', f.root.id, undefined), { status: 'available', requestId: null });
    assert.equal((await f.req('guest', `/api/pages/${f.root.id}`, 'GET', undefined, workspace.id)).status, 403);
    const messages = await inbox('owner');
    assert.equal(messages.length, 1);
    const ownerNotice = messages[0]!;
    assert.deepEqual({
      kind: ownerNotice.kind, pageId: ownerNotice.pageId, pageTitle: ownerNotice.pageTitle, authorName: ownerNotice.authorName,
      text: ownerNotice.text, rootId: ownerNotice.rootId, commentId: ownerNotice.commentId,
      requestId: ownerNotice.requestId, requestStatus: ownerNotice.requestStatus,
    }, {
      kind: 'pageAccessRequest', pageId: f.root.id, pageTitle: f.root.title, authorName: 'Guest', text: note,
      rootId: null, commentId: null, requestId: requested.requestId, requestStatus: 'pending',
    });
    assert.deepEqual(await inbox('owner', 'discussion'), []);
    assert.equal((await f.grant('edit', 'other@example.test')).status, 200);
    assert.equal((await decisions('other', requested.requestId, 'approve', 'view')).status, 404);
    assert.equal((await decisions('owner', requested.requestId, 'approve', 'full')).status, 400);

    const approvals = await Promise.all([
      decisions('owner', requested.requestId, 'approve', 'comment'),
      decisions('owner', requested.requestId, 'approve', 'comment'),
    ]);
    for (const response of approvals) {
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(await response.json(), { success: true, status: 'approved' });
    }
    assert.equal((await decisions('owner', requested.requestId, 'decline')).status, 409);
    const granted = await f.req('guest', `/api/pages/${f.root.id}`, 'GET', undefined, f.w.id);
    assert.equal(granted.status, 200);
    assert.equal((await granted.json() as { permission: string }).permission, 'comment');
    assert.deepEqual(await requestStatus('guest'), { status: 'accessible', requestId: requested.requestId });
    assert.deepEqual(await submit(f.root.id, {}), { status: 'accessible', requestId: requested.requestId });
    const received = await inbox('guest');
    assert.equal(received.length, 1);
    assert.deepEqual([received[0]?.kind, received[0]?.pageId, received[0]?.authorName, received[0]?.text], ['pageShare', f.root.id, 'Owner', null]);
    assert.equal((await inbox('owner'))[0]?.requestStatus, 'approved');
    assert.equal((await f.req('owner', `${f.endpoint}/people/guest`, 'DELETE')).status, 200);
    assert.deepEqual(await requestStatus('guest'), { status: 'available', requestId: null });
    assert.equal((await f.req('guest', `/api/pages/${f.root.id}`, 'GET', undefined, workspace.id)).status, 403);

    assert.equal((await f.grant('full', 'other@example.test')).status, 200);
    const child = await submit(f.child.id, {});
    assert.ok(child.requestId);
    assert.equal((await inbox('owner')).find(({ requestId }) => requestId === child.requestId)?.text, null);
    assert.deepEqual(await (await decisions('other', child.requestId, 'decline')).json(), { success: true, status: 'declined' });
    assert.deepEqual(await requestStatus('guest', f.child.id), { status: 'declined', requestId: child.requestId });
    assert.equal((await f.req('guest', `/api/pages/${f.child.id}`, 'GET', undefined, workspace.id)).status, 403);
    const retried = await submit(f.child.id, { message: 'Trying again' });
    assert.equal(retried.status, 'pending');
    assert.ok(retried.requestId && retried.requestId !== child.requestId);
    assert.equal((await f.req('owner', `/api/pages/${f.child.id}/sharing/people`, 'POST', {
      email: 'guest@example.test', permission: 'edit',
    })).status, 200);
    assert.deepEqual(await requestStatus('guest', f.child.id), { status: 'accessible', requestId: null });
    assert.deepEqual(await (await decisions('owner', retried.requestId, 'approve', 'view')).json(), { success: true, status: 'approved' });
    const interveningGrant = await f.req('guest', `/api/pages/${f.child.id}`, 'GET', undefined, f.w.id);
    assert.equal((await interveningGrant.json() as { permission: string }).permission, 'edit');
    assert.equal((await inbox('guest')).filter(({ pageId }) => pageId === f.child.id).length, 1);

    const upgradeRequest = await submit(f.root.id, {});
    assert.ok(upgradeRequest.requestId);
    assert.equal((await f.req('other', `${f.endpoint}/people`, 'POST', {
      email: 'guest@example.test', permission: 'view', message: 'Initial View grant',
    })).status, 200);
    const viewNotice = (await inbox('guest')).find(({ pageId }) => pageId === f.root.id);
    assert.ok(viewNotice);
    const grantBeforeUpgrade = f.db.sqlite.prepare(`
      SELECT permission, created_at, granted_by FROM page_permissions WHERE page_id = ? AND user_id = 'guest'
    `).get(f.root.id);
    assert.equal(grantBeforeUpgrade?.permission, 'view');
    assert.deepEqual(await (await decisions('owner', upgradeRequest.requestId, 'approve', 'edit')).json(), { success: true, status: 'approved' });
    const editGrant = await f.req('guest', `/api/pages/${f.root.id}`, 'GET', undefined, f.w.id);
    assert.equal((await editGrant.json() as { permission: string }).permission, 'edit');
    const grantAfterUpgrade = f.db.sqlite.prepare(`
      SELECT permission, created_at, granted_by FROM page_permissions WHERE page_id = ? AND user_id = 'guest'
    `).get(f.root.id);
    assert.deepEqual({ ...grantAfterUpgrade }, { ...grantBeforeUpgrade, permission: 'edit' });
    assert.deepEqual((await inbox('guest')).filter(({ pageId }) => pageId === f.root.id), [viewNotice]);

    assert.equal((await f.req('owner', `/api/pages/${f.privatePage.id}/sharing`, 'PUT', { access: 'link', permission: 'view' })).status, 200);
    assert.deepEqual(await requestStatus('guest', f.privatePage.id), { status: 'available', requestId: null });
  } finally {
    f.close();
  }
});

test('edit access requests keep separate pending state and distinguish real permission upgrades in Inbox', async () => {
  const f = await fixture();
  try {
    type Status = { status: string; requestId: string | null };
    type Notice = {
      id: string; kind: string; pageId: string; pageTitle: string; rootId: string | null; commentId: string | null;
      requestId?: string; requestStatus?: string; requestedPermission?: 'edit'; authorName: string; text: string | null;
      read: boolean; archived: boolean; createdAt: number;
    };
    const accessPath = (pageId: string, edit = true) => `/api/pages/${pageId}/access-request${edit ? '?intent=edit' : ''}`;
    const status = async (pageId: string, edit = true) => {
      const response = await f.req('guest', accessPath(pageId, edit));
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as Status;
    };
    const submit = async (pageId: string, message?: string, edit = true) => {
      const response = await f.req('guest', accessPath(pageId, edit), 'POST', { message });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as Status;
    };
    const share = (pageId: string, permission: string, message?: string) =>
      f.req('owner', `/api/pages/${pageId}/sharing/people`, 'POST', { email: 'guest@example.test', permission, message });
    const decide = (id: string, decision: string, permission?: string) =>
      f.req('owner', `/api/access-requests/${id}`, 'PATCH', { decision, permission }, f.w.id);
    const feed = async (actor: string, inboxStatus = 'active') => {
      const response = await f.req(actor, `/api/inbox?kind=access&status=${inboxStatus}`, 'GET', undefined, f.w.id);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { items: Notice[]; unreadCount: number };
    };
    const document = JSON.stringify([{ id: 'body', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Written after approval', styles: {} }], children: [] }]);
    const writePage = (pageId: string) => f.req('guest', `/api/pages/${pageId}/content`, 'PUT', { content: document }, f.w.id);
    const pagePermission = async (pageId: string) => {
      const response = await f.req('guest', `/api/pages/${pageId}`, 'GET', undefined, f.w.id);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { permission: string }).permission;
    };

    assert.equal((await f.req('guest', accessPath(f.root.id))).status, 404);
    assert.equal((await f.req('guest', accessPath(f.root.id), 'POST', {})).status, 404);
    assert.equal((await f.req('guest', `/api/pages/${f.root.id}/access-request?intent=full`, 'POST', {})).status, 400);
    const old = await submit(f.root.id, 'Original request for any access', false);
    assert.ok(old.requestId);
    assert.equal((await share(f.root.id, 'view', 'Initial sharing note')).status, 200);
    assert.deepEqual(await status(f.root.id, false), { status: 'accessible', requestId: null });
    assert.deepEqual(await status(f.root.id), { status: 'available', requestId: null });
    const originalShare = (await feed('guest')).items[0]!;
    assert.equal(originalShare.kind, 'pageShare');
    assert.equal((await f.req('guest', `/api/inbox/${originalShare.id}`, 'PATCH', { read: true, archived: true }, f.w.id)).status, 200);

    const requested = await submit(f.root.id, '  I can edit this document. ');
    assert.ok(requested.requestId && requested.requestId !== old.requestId);
    assert.equal(requested.status, 'pending');
    assert.deepEqual(await submit(f.root.id, 'Ignored replacement'), requested);
    const managerRequests = (await feed('owner')).items;
    assert.equal(managerRequests.length, 2);
    assert.equal(managerRequests.find(({ requestId }) => requestId === old.requestId)?.requestedPermission, undefined);
    const editNotice = managerRequests.find(({ requestId }) => requestId === requested.requestId);
    assert.deepEqual([editNotice?.kind, editNotice?.requestedPermission, editNotice?.requestStatus, editNotice?.text],
      ['pageAccessRequest', 'edit', 'pending', 'I can edit this document.']);
    assert.equal((await decide(requested.requestId, 'approve', 'view')).status, 400);
    assert.equal((await decide(requested.requestId, 'approve', 'full')).status, 400);
    assert.deepEqual(await status(f.root.id), requested);
    assert.equal(await pagePermission(f.root.id), 'view');
    assert.equal((await writePage(f.root.id)).status, 403);

    const approval = await decide(requested.requestId, 'approve');
    assert.equal(approval.status, 200, await approval.clone().text());
    assert.deepEqual(await approval.json(), { success: true, status: 'approved' });
    assert.equal((await decide(requested.requestId, 'approve', 'edit')).status, 200);
    assert.equal(await pagePermission(f.root.id), 'edit');
    assert.equal((await writePage(f.root.id)).status, 200);
    assert.deepEqual(await status(f.root.id), { status: 'accessible', requestId: requested.requestId });
    const current = await feed('guest');
    assert.equal(current.unreadCount, 1);
    assert.equal(current.items.length, 1);
    const upgraded = current.items[0]!;
    assert.deepEqual(upgraded, {
      id: upgraded.id, pageId: f.root.id, pageTitle: f.root.title, kind: 'pageEditAccessGranted', createdAt: upgraded.createdAt,
      rootId: null, commentId: null, text: null, authorName: 'Owner', read: false, archived: false,
    });
    assert.deepEqual((await feed('guest', 'archived')).items, [{ ...originalShare, read: true, archived: true }]);
    const resolved = (await feed('owner')).items.find(({ requestId }) => requestId === requested.requestId);
    assert.equal(resolved?.requestStatus, 'approved');
    assert.equal((await feed('owner')).items.find(({ requestId }) => requestId === old.requestId)?.requestStatus, 'pending');

    assert.equal((await f.req('owner', `${f.endpoint}/people/guest`, 'PUT', { permission: 'view' })).status, 200);
    assert.deepEqual(await status(f.root.id), { status: 'available', requestId: null });
    assert.ok((await feed('guest')).items.every(({ id }) => id !== upgraded.id));
    assert.equal((await f.req('guest', `/api/inbox/${upgraded.id}`, 'PATCH', { read: true }, f.w.id)).status, 404);
    const inherited = await submit(f.child.id);
    assert.ok(inherited.requestId);
    assert.equal(await pagePermission(f.child.id), 'view');
    assert.equal((await decide(inherited.requestId, 'approve', 'edit')).status, 200);
    assert.equal(await pagePermission(f.child.id), 'edit');
    assert.equal((await writePage(f.child.id)).status, 200);
    assert.deepEqual((await feed('guest')).items.filter(({ pageId }) => pageId === f.child.id).map(({ kind }) => kind), ['pageEditAccessGranted']);

    assert.equal((await share(f.privatePage.id, 'comment')).status, 200);
    const declined = await submit(f.privatePage.id);
    assert.ok(declined.requestId);
    assert.equal((await decide(declined.requestId, 'decline')).status, 200);
    assert.deepEqual(await status(f.privatePage.id), { status: 'declined', requestId: declined.requestId });
    assert.equal(await pagePermission(f.privatePage.id), 'comment');
    assert.equal((await writePage(f.privatePage.id)).status, 403);
    assert.deepEqual((await feed('guest')).items.filter(({ pageId }) => pageId === f.privatePage.id).map(({ kind }) => kind), ['pageShare']);

    const stale = await submit(f.privatePage.id);
    assert.ok(stale.requestId && stale.requestId !== declined.requestId);
    const privateSharing = `/api/pages/${f.privatePage.id}/sharing`;
    assert.equal((await f.req('owner', `${privateSharing}/people/guest`, 'DELETE')).status, 200);
    assert.equal((await f.req('guest', accessPath(f.privatePage.id))).status, 404);
    assert.equal((await decide(stale.requestId, 'approve', 'edit')).status, 409);
    assert.equal((await share(f.privatePage.id, 'edit')).status, 200);
    assert.equal((await decide(stale.requestId, 'approve', 'edit')).status, 200);
    assert.deepEqual((await feed('guest')).items.filter(({ pageId }) => pageId === f.privatePage.id).map(({ kind }) => kind), ['pageShare']);
  } finally {
    f.close();
  }
});

test('workspace activity pages through discoverable pages and keeps personal Inbox unread state separate', async () => {
  const f = await fixture();
  try {
    const path = '/api/inbox/workspace-updates';
    const get = (user: string, workspaceId?: string, cursor?: string, linkPageId?: string) => f.req(
      user, cursor === undefined ? path : `${path}?cursor=${encodeURIComponent(cursor)}`, 'GET', undefined, workspaceId, linkPageId,
    );
    const feed = async (user: string, workspaceId = f.w.id, cursor?: string, linkPageId?: string) => {
      const response = await get(user, workspaceId, cursor, linkPageId);
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      return await response.json() as {
        items: Array<{ id: string; pageId: string; pageTitle: string; kind: WorkspaceActivityKind; authorName: string; createdAt: number }>;
        nextCursor: string | null;
        unreadCount: number;
      };
    };
    const record = (pageId: string, kind: WorkspaceActivityKind, createdAt: number, actorId = 'owner') =>
      recordWorkspaceActivity(f.db, { pageId, kind, createdAt, actorId, authorName: actorId === 'owner' ? 'Owner' : 'Guest' }).execute();

    assert.equal((await f.grant('view')).status, 200);
    assert.equal((await f.req('owner', `/api/pages/${f.privatePage.id}/sharing`, 'PUT', { access: 'link', permission: 'view' })).status, 200);
    const workspace = (await (await f.req('guest', '/api/workspaces', 'POST', { name: 'Guest space' })).json() as { workspace: Workspace }).workspace;
    const outside = (await (await f.req('guest', '/api/pages', 'POST', { title: 'Outside activity' }, workspace.id)).json()) as Page;
    f.db.sqlite.exec('DELETE FROM workspace_activity');

    for (let index = 1; index <= 21; index++) {
      record(index % 2 ? f.child.id : f.root.id, 'pageMoved', index);
    }
    record(f.child.id, 'pageEdited', 100);
    record(f.child.id, 'pageEdited', 200);
    record(f.child.id, 'pageEdited', 210, 'guest');
    record(f.child.id, 'databaseEdited', 220);
    record(f.child.id, 'pageEdited', 300_000);
    record(f.privatePage.id, 'pageMoved', 400_000);
    record(outside.id, 'pageCreated', 500_000, 'guest');

    assert.equal((await get('', f.w.id)).status, 401);
    assert.equal((await get('guest')).status, 400);
    assert.equal((await get('other', f.w.id)).status, 403);
    assert.equal((await get('guest', f.w.id, 'junk')).status, 400);
    assert.equal((await f.req('guest', `/api/pages/${f.privatePage.id}`, 'GET', undefined, undefined, f.privatePage.id)).status, 200);
    const first = await feed('guest', f.w.id, undefined, f.privatePage.id);
    assert.equal(first.unreadCount, 1);
    assert.equal(first.items.length, 20);
    assert.ok(first.nextCursor);
    assert.deepEqual(first.items.slice(0, 4).map(({ kind, authorName, createdAt }) => [kind, authorName, createdAt]), [
      ['pageEdited', 'Owner', 300_000], ['databaseEdited', 'Owner', 220],
      ['pageEdited', 'Guest', 210], ['pageEdited', 'Owner', 100],
    ]);
    const second = await feed('guest', f.w.id, first.nextCursor);
    assert.deepEqual(second.items.map(({ createdAt }) => createdAt), [5, 4, 3, 2, 1]);
    assert.equal(second.nextCursor, null);
    const seen = [...first.items, ...second.items];
    assert.equal(new Set(seen.map(({ id }) => id)).size, 25);
    assert.ok(seen.every(({ pageId }) => pageId === f.root.id || pageId === f.child.id));
    assert.deepEqual(Object.keys(first.items[0]!).sort(), ['authorName', 'createdAt', 'id', 'kind', 'pageId', 'pageTitle']);
    assert.equal((await get('guest', workspace.id, first.nextCursor)).status, 400);
    assert.deepEqual((await feed('guest', workspace.id)).items.map(({ pageId }) => pageId), [outside.id]);
    assert.ok((await feed('owner')).items.some(({ pageId }) => pageId === f.privatePage.id));

    await f.archiveAccess('guest');
    const afterArchive = await feed('guest');
    assert.equal(afterArchive.unreadCount, 0);
    assert.deepEqual(afterArchive.items, first.items);
    assert.equal((await f.req('guest', `/api/inbox/${first.items[0]!.id}`, 'PATCH', { read: true }, f.w.id)).status, 404);
    assert.equal((await f.req('owner', `/api/pages/${f.child.id}/sharing/people`, 'POST', { email: 'guest@example.test', permission: 'view' })).status, 200);
    assert.equal((await f.req('owner', f.endpoint + '/people/guest', 'DELETE')).status, 200);
    const remaining = await feed('guest');
    assert.ok(remaining.items.length > 0);
    assert.ok(remaining.items.every(({ pageId }) => pageId === f.child.id));

    assert.equal((await f.req('owner', `/api/pages/${f.child.id}`, 'DELETE', undefined, f.w.id)).status, 200);
    assert.ok((await feed('owner')).items.every(({ pageId }) => pageId !== f.child.id));
    assert.equal((await get('guest', f.w.id)).status, 403);
  } finally {
    f.close();
  }
});

test('workspace activity records comments once and does not retain deleted comment targets', async () => {
  const f = await fixture();
  try {
    const path = `/api/comments/${f.root.id}`;
    const post = async (text: string, parentId?: string) => {
      const response = await f.req('owner', path, 'POST', { text, parentId }, f.w.id);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { comment: Comment }).comment;
    };
    const recordComment = (comment: Comment, rootId?: string, actorId = 'owner') =>
      recordWorkspaceActivity(f.db, { pageId: f.root.id, kind: 'commentPosted', actorId, authorName: 'Owner',
        createdAt: comment.createdAt, commentId: comment.id, rootId }).execute();
    const read = async () => {
      const response = await f.req('owner', '/api/inbox/workspace-updates', 'GET', undefined, f.w.id);
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { items: Array<{ kind: string; commentId?: string; rootId?: string }> }).items
        .filter(({ kind }) => kind === 'commentPosted');
    };

    const root = await post('Root comment text does not belong in activity response');
    const reply = await post('Another omitted text', root.id);
    f.db.sqlite.prepare('DELETE FROM workspace_activity WHERE page_id = ?').run(f.root.id);
    assert.equal(recordComment(reply, reply.id).meta.changes, 0);
    assert.equal(recordComment(reply, undefined, 'guest').meta.changes, 0);
    assert.equal(recordComment(reply).meta.changes, 1);
    assert.equal(recordComment(reply).meta.changes, 0);
    assert.equal(recordComment(root, root.id).meta.changes, 1);
    assert.deepEqual((await read()).map(({ commentId, rootId }) => [commentId, rootId]).sort(), [
      [root.id, root.id], [reply.id, root.id],
    ].sort());
    assert.ok((await read()).every((item) => !('text' in item)));
    assert.equal((await f.req('owner', `${path}/${root.id}`, 'DELETE', undefined, f.w.id)).status, 200);
    assert.deepEqual(await read(), []);

    const guarded = () => recordWorkspaceActivity(f.db, {
      pageId: f.child.id, kind: 'pageSharingChanged', actorId: 'owner', authorName: 'Owner', requireChange: true,
    }).execute();
    f.db.atomic(() => {
      f.db.sqlite.prepare('UPDATE pages_meta SET title = title WHERE id = ?').run('missing');
      assert.equal(guarded().meta.changes, 0);
      f.db.sqlite.prepare('UPDATE pages_meta SET title = title WHERE id = ?').run(f.child.id);
      assert.equal(guarded().meta.changes, 1);
    });
  } finally {
    f.close();
  }
});

test('Trash returns scoped archive previews and only shows parent captions the reader can access', async () => {
  const f = await fixture();
  try {
    const scope = f.w.id;
    const otherWorkspace = (await (await f.req('owner', '/api/workspaces', 'POST', { name: 'Other workspace' })).json() as {
      workspace: Workspace;
    }).workspace.id;
    const create = async (actor: string, fields: { title: string; parentId?: string; wrappedKey?: string; scope?: 'team'; teamId?: string | null }) => {
      const response = await f.req(actor, '/api/pages', 'POST', fields, scope);
      assert.ok(response.ok, await response.clone().text());
      return await response.json() as Page;
    };
    const write = (actor: string, page: Page, content: string) =>
      f.req(actor, `/api/pages/${page.id}/content`, 'PUT', { content }, scope);
    const remove = (actor: string, page: Page) => f.req(actor, `/api/pages/${page.id}`, 'DELETE', undefined, scope);
    const list = async (actor: string) => {
      const response = await f.req(actor, '/api/trash', 'GET', undefined, scope);
      assert.ok(response.ok, await response.clone().text());
      return (await response.json() as { items: TrashListItem[] }).items;
    };
    const itemOf = async (actor: string, title: string) => {
      const item = (await list(actor)).find((candidate) => candidate.title === title);
      assert.ok(item, title);
      return item;
    };

    const content = JSON.stringify([
      { id: 'heading', type: 'heading', props: { level: 2 },
        content: [{ type: 'text', text: '보관 시점의 본문', styles: { bold: true, link: 'file:///not-a-service-link' } }], children: [] },
      { id: 'linked', type: 'linkedDatabase',
        props: { linkedViewId: '11f62763-b69d-4b3e-adad-7a9387a6793b', linkedSnapshot: 'never expose stored embed payload' },
        content: [], children: [] },
    ]);
    assert.equal((await write('owner', f.child, content)).status, 200);
    const contentTimestamp = Number(f.db.sqlite.prepare('SELECT updated_at FROM page_content WHERE page_id=?').get(f.child.id)!.updated_at);
    assert.equal((await remove('owner', f.root)).status, 200);
    const item = await itemOf('owner', f.child.title);
    assert.deepEqual(item.parentPath, [{ id: f.root.id, title: f.root.title }]);
    assert.equal(item.updatedAt, contentTimestamp);
    assert.equal(item.scope, 'personal');
    assert.deepEqual(item.lastEditor, { id: 'owner', name: 'Owner' });
    const itemPath = `/api/trash/${item.trashId}`;
    assert.equal((await f.req('guest', itemPath)).status, 404);
    assert.equal((await f.req('anonymous', itemPath)).status, 401);
    assert.equal((await f.req('owner', itemPath, 'GET', undefined, otherWorkspace)).status, 404);
    assert.equal((await f.req('owner', itemPath + '/restore', 'POST', undefined, otherWorkspace)).status, 404);
    assert.equal((await f.req('owner', itemPath, 'DELETE', undefined, otherWorkspace)).status, 404);

    const response = await f.req('owner', itemPath, 'GET', undefined, scope);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Cache-Control') ?? '', /no-store/);
    const saved = await response.json() as TrashPreview;
    assert.deepEqual(saved.item, item);
    assert.equal(saved.preview.type, 'doc');
    assert.match(saved.preview.content, /보관 시점의 본문/);
    assert.doesNotMatch(saved.preview.content, /linkedViewId|linkedSnapshot|not-a-service-link/);
    assert.equal((await f.req('owner', `/api/pages/${f.child.id}`)).status, 404);
    assert.equal((await f.req('owner', itemPath + '/restore', 'POST')).status, 200);
    assert.equal((await f.req('owner', itemPath, 'GET', undefined, scope)).status, 404);

    const protectedPage = await create('owner', { title: '잠긴 문서', wrappedKey: 'wrapped-secret' });
    assert.equal((await write('owner', protectedPage, 'encrypted-content-not-for-preview')).status, 200);
    assert.equal((await remove('owner', protectedPage)).status, 200);
    const encrypted = await itemOf('owner', protectedPage.title);
    const protectedResponse = await f.req('owner', `/api/trash/${encrypted.trashId}`, 'GET', undefined, scope);
    const protectedText = await protectedResponse.text();
    assert.doesNotMatch(protectedText, /wrapped-secret|encrypted-content-not-for-preview/);
    assert.deepEqual((JSON.parse(protectedText) as TrashPreview).preview, { type: 'unavailable', reason: 'protected' });

    const teamId = f.w.defaultTeamId;
    assert.ok(teamId);
    f.db.sqlite.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at) VALUES(?,'guest','member',?)").run(scope, Date.now());
    f.db.sqlite.prepare("INSERT INTO team_members(team_id,user_id,joined_at) VALUES(?,'guest',?)").run(teamId, Date.now());
    const parent = await create('owner', { title: 'Hidden team ancestor', scope: 'team', teamId });
    const sharing = `/api/pages/${parent.id}/sharing`;
    assert.equal((await f.req('owner', sharing, 'PUT', { access: 'restricted', permission: 'view' }, scope)).status, 200);
    assert.equal((await f.req('owner', sharing + '/people', 'POST', { email: 'guest@example.test', permission: 'edit' }, scope)).status, 200);
    const teamChild = await create('guest', { title: 'Team child owned by actor', parentId: parent.id, scope: 'team', teamId });
    const coDeleted = await create('guest', { title: 'Co-deleted team child', parentId: parent.id, scope: 'team', teamId });
    assert.equal((await f.req('owner', sharing + '/people/guest', 'DELETE', undefined, scope)).status, 200);
    assert.equal((await f.req('guest', `/api/pages/${parent.id}`, 'GET', undefined, scope)).status, 403);
    assert.equal((await remove('guest', teamChild)).status, 200);
    const restricted = await itemOf('guest', teamChild.title);
    assert.deepEqual(restricted.parentPath, []);
    assert.equal(restricted.scope, 'team');
    assert.equal(restricted.teamspace?.id, teamId);
    assert.ok(restricted.teamspace?.name);
    const restrictedResponse = await f.req('guest', `/api/trash/${restricted.trashId}`, 'GET', undefined, scope);
    assert.equal(restrictedResponse.status, 200);
    assert.doesNotMatch(await restrictedResponse.text(), /Hidden team ancestor/);
    assert.equal((await remove('owner', parent)).status, 200);
    const archivedChild = await itemOf('guest', coDeleted.title);
    assert.deepEqual(archivedChild.parentPath, []);
    const childPreview = await f.req('guest', `/api/trash/${archivedChild.trashId}`, 'GET', undefined, scope);
    assert.equal(childPreview.status, 200);
    assert.doesNotMatch(await childPreview.text(), /Hidden team ancestor/);

    const doomedTeam = (await (await f.req('owner', '/api/teams', 'POST', { name: 'Decommissioned team' }, scope)).json()) as { id: string };
    const fallbackPage = await create('owner', { title: 'Personal fallback', scope: 'team', teamId: doomedTeam.id });
    assert.equal((await f.req('owner', `/api/teams/${doomedTeam.id}`, 'DELETE', undefined, scope)).status, 200);
    const fallback = await itemOf('owner', fallbackPage.title);
    assert.equal(fallback.restorePlacement, 'personal');
    assert.equal(fallback.teamspace, undefined);
    const restored = await f.req('owner', `/api/trash/${fallback.trashId}/restore`, 'POST', undefined, scope);
    assert.equal(restored.status, 200);
    assert.equal((await restored.json() as { page: Page }).page.scope, 'personal');

    f.db.sqlite.prepare('INSERT INTO trash_meta(trash_id,page_id,page_meta_json,deleted_at) VALUES(?,?,?,?)')
      .run('legacy-entry', 'legacy-page', JSON.stringify({ title: 'Legacy page', ownerId: 'owner' }), contentTimestamp);
    f.db.sqlite.prepare('INSERT INTO trash_content (trash_id,type,content,deleted_at) VALUES(?,?,?,?)')
      .run('legacy-entry', 'doc', '{Legacy raw payload', contentTimestamp);
    const legacy = await f.req('owner', '/api/trash/legacy-entry');
    assert.equal(legacy.status, 200);
    const legacyPayload = await legacy.text();
    assert.doesNotMatch(legacyPayload, /Legacy raw payload/);
    assert.deepEqual((JSON.parse(legacyPayload) as TrashPreview).preview, { type: 'unavailable', reason: 'unsupported' });
  } finally {
    f.close();
  }
});

test('Trash preserves the actual editor through delete and restore, respecting identity grants and invalidated edits', async () => {
  const f = await fixture();
  try {
    const { id } = f.root;
    const readEditor = (pageId = id) =>
      f.db.sqlite.prepare('SELECT user_id,edited_at FROM page_last_editors WHERE page_id=?').get(pageId);
    assert.equal(readEditor()?.user_id, 'owner', 'A new page records its actual creation actor');
    assert.equal((await f.grant('edit')).status, 200);
    assert.equal((await f.req('guest', `/api/pages/${id}/content`, 'PUT', { content: '# A real editor' })).status, 200);
    const original = readEditor();
    assert.equal(original?.user_id, 'guest');
    assert.ok(typeof original.edited_at === 'number');

    assert.equal((await f.req('owner', `/api/pages/${id}/content`, 'PUT', { content: '# A real editor' })).status, 200);
    assert.deepEqual(readEditor(), original, 'Identical saves do not replace the last real editor');
    await f.db.batch([
      f.db.prepare("UPDATE page_content SET content='uncommitted' WHERE page_id=? AND content='impossible'").bind(id),
      recordPageEditor(f.db, id, 'owner', Number(original.edited_at) + 1, true),
    ]);
    assert.deepEqual(readEditor(), original, 'A failed conditional write cannot claim attribution');
    f.db.sqlite.prepare('UPDATE page_content SET content=? WHERE page_id=?').run('# A real editor\n', id);
    assert.deepEqual(readEditor(), original, 'Same-revision background serialization retains attribution');

    f.db.sqlite.prepare('UPDATE page_content SET content=?,updated_at=updated_at+1 WHERE page_id=?')
      .run('# Unattributed write', id);
    assert.equal(readEditor(), undefined, 'An unattributed changed revision clears the old editor');
    assert.equal((await f.req('guest', `/api/pages/${id}`, 'PUT', { title: 'Retitled by Guest' })).status, 200);
    const retitled = readEditor();
    assert.equal(retitled?.user_id, 'guest');
    assert.ok(typeof retitled.edited_at === 'number');
    assert.equal((await f.req('owner', `/api/pages/${id}`, 'PUT', { title: 'Retitled by Guest' })).status, 200);
    assert.deepEqual(readEditor(), retitled);
    f.db.sqlite.prepare('UPDATE pages_meta SET icon=? WHERE id=?').run('★', id);
    assert.equal(readEditor(), undefined, 'Unknown metadata writes invalidate old provenance');

    assert.equal((await f.req('guest', `/api/pages/${id}/content`, 'PUT', { content: '# Latest actual edit' })).status, 200);
    const latest = readEditor();
    assert.equal(latest?.user_id, 'guest');
    assert.equal((await f.req('owner', `/api/pages/${id}`, 'DELETE')).status, 200);
    assert.equal(readEditor(), undefined, 'Live provenance is generation-bound and cascades into the archive');
    const archive = f.db.sqlite.prepare('SELECT trash_id,page_meta_json FROM trash_meta WHERE page_id=?').get(id)!;
    assert.equal(JSON.parse(String(archive.page_meta_json))._lastEditorId, 'guest');
    assert.equal(JSON.parse(String(archive.page_meta_json))._lastEditorAt, latest.edited_at);
    const path = `/api/trash/${archive.trash_id}`;
    const detail = async () => {
      const response = await f.req('owner', path, 'GET', undefined, f.w.id);
      assert.equal(response.status, 200);
      return await response.json() as TrashPreview;
    };
    assert.deepEqual((await detail()).item.lastEditor, { id: 'guest', name: 'Guest' });
    f.db.sqlite.prepare("UPDATE users SET name='Current Guest Name' WHERE id='guest'").run();
    assert.deepEqual((await detail()).item.lastEditor, { id: 'guest', name: 'Current Guest Name' });
    f.db.sqlite.prepare("DELETE FROM page_permissions WHERE page_id=? AND user_id='guest'").run(id);
    assert.equal((await detail()).item.lastEditor, undefined, 'A former external contributor is no longer visible');

    assert.equal((await f.req('owner', path + '/restore', 'POST', undefined, f.w.id)).status, 200);
    assert.deepEqual(readEditor(), latest, 'Restoring an archive retains the editor and original edit timestamp');
    f.db.sqlite.prepare('DELETE FROM page_content WHERE page_id=?').run(id);
    assert.equal(readEditor(), undefined, 'Removing the live content invalidates its provenance');
  } finally {
    f.close();
  }
});

test('expiry racing a normal Trash restore cannot resurrect a page but the retained snapshot can be recovered', async () => {
  const f = await fixture();
  const batch = f.db.batch.bind(f.db);
  try {
    const path = `/api/pages/${f.privatePage.id}`;
    assert.equal((await f.req('owner', `${path}/content`, 'PUT', { content: '# Retained document' }, f.w.id)).status, 200);
    assert.equal((await f.req('owner', path, 'DELETE', undefined, f.w.id)).status, 200);
    const { items } = await (await f.req('owner', '/api/trash', 'GET', undefined, f.w.id)).json() as { items: TrashListItem[] };
    const item = items.find(({ title }) => title === f.privatePage.title)!;
    const retention = 30 * 24 * 60 * 60 * 1000;
    assert.equal(item.expiresAt, item.deletedAt + retention);
    const archive = `/api/trash/${item.trashId}`;
    const expires = f.db.sqlite.prepare('UPDATE trash_meta SET trash_expires_at=? WHERE trash_id=?');

    let raced = false;
    f.db.batch = async (statements) => {
      if (!raced && statements.some((statement) => (statement as unknown as { sql: string }).sql.includes('trash_snapshot_unavailable'))) {
        raced = true;
        expires.run(Date.now() - 1, item.trashId);
      }
      return batch(statements);
    };
    assert.equal((await f.req('owner', `${archive}/restore`, 'POST', undefined, f.w.id)).status, 404);
    f.db.batch = batch;
    assert.equal(raced, true);
    for (const [method, url] of [['GET', path], ['GET', archive], ['DELETE', archive]])
      assert.equal((await f.req('owner', url!, method, undefined, f.w.id)).status, 404);
    assert.deepEqual((await listRecoverableTrash(f.db.binding(), f.w.id)).map(({ trashId }) => trashId), [item.trashId]);

    expires.run(Date.now() - retention, item.trashId);
    assert.equal(await restoreExpiredTrash(f.db.binding(), item.trashId), null, 'Recovery ends even before the physical sweep');
    expires.run(Date.now() - retention + 60_000, item.trashId);
    const page = await restoreExpiredTrash(f.db.binding(), item.trashId);
    assert.equal(page?.id, f.privatePage.id);
    assert.deepEqual(await listRecoverableTrash(f.db.binding(), f.w.id), []);
    const restored = await f.req('owner', path, 'GET', undefined, f.w.id);
    assert.equal(restored.status, 200);
    assert.equal((await restored.json() as Page & { content: string }).content, '# Retained document');
    assert.equal((await f.req('guest', path)).status, 403);
  } finally {
    f.db.batch = batch;
    f.close();
  }
});
