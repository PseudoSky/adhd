/**
 * guards: get rejects claim fields or leaks unrequested or released claims.
 * tier: S
 * cites: GitHub #35, SPEC.md §§6.3.5 and 6.5 (claim field projection).
 * tags: backlog, get, query
 * teeth: before the change, get rejected the unknown field "claimedBy".
 */
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  openTestIssueStore,
  removeTestIssueStoreDir,
  seedProject,
} from '../../helpers/open-test-issue-store.js';
import { freshTmpDir } from '../../helpers/tmp-store.js';
import { getIssue } from '../../../src/query/get.js';
import { queryIssues } from '../../../src/query/query.js';
import { claim } from '../../../src/write/claim.js';
import { createIssue } from '../../../src/write/create-issue.js';

it('projects only the requested claim fields until release', async () => {
  const dir = freshTmpDir('get-claim');
  const store = await openTestIssueStore(join(dir, 'backlog.db'));
  try {
    const { projectUid } = await seedProject(store, 'claim-fields');
    const { uid } = await createIssue(store, {
      project: projectUid,
      title: 'Claim this issue',
      body: 'Read back the lease',
      assignee: 'owner',
      by: 'filer',
    });
    if (!uid) throw new Error('Failed to create the test issue');

    const by = 'worker';
    const fields = ['claimedBy', 'claimedAt'] as const;
    const { claimedAt } = await claim(store, { uid, by, action: 'claim' });
    expect(claimedAt).toEqual(expect.any(String));
    const expected = { uid, claimedBy: by, claimedAt };
    expect(await getIssue(store.graph, { uid, fields })).toStrictEqual(
      expected,
    );
    expect(
      await getIssue(store.graph, { uid, fields: ['claimedBy'] }),
    ).toStrictEqual({ uid, claimedBy: by });
    expect(
      await getIssue(store.graph, { uid, fields: ['claimedAt'] }),
    ).toStrictEqual({ uid, claimedAt });
    const defaults = await getIssue(store.graph, { uid });
    expect(defaults).not.toHaveProperty('claimedBy');
    expect(defaults).not.toHaveProperty('claimedAt');
    expect(await queryIssues(store, { fields })).toMatchObject({
      view: 'list',
      items: [expected],
    });

    await claim(store, { uid, by, action: 'release' });
    expect(await getIssue(store.graph, { uid, fields })).toStrictEqual({ uid });
  } finally {
    await store.close();
    removeTestIssueStoreDir(dir);
  }
});
