/**
 * guards: auth closes a shared Chrome that was already running or that holds another web page, cutting off a search
 * tier: S
 * cites: backlog a44cc739
 * teeth: red: npx vitest run test/unit/webauthn/disposal.spec.ts -> 1 failed, with the launched or other-page condition removed, or the own-tab filter passing everything
 */
import { describe, expect, it } from 'vitest';
import {
  shouldCloseBrowser,
  withoutOwnTarget,
} from '../../../src/lib/webauthn/authenticate.js';

describe('shouldCloseBrowser', () => {
  it('closes only on request, and only a Chrome this call started with no other web page open', () => {
    expect(
      shouldCloseBrowser({
        launched: true,
        disposal: undefined,
        otherPages: 0,
      }),
    ).toBe(false);
    expect(
      shouldCloseBrowser({ launched: true, disposal: 'close', otherPages: 0 }),
    ).toBe(true);
    expect(
      shouldCloseBrowser({ launched: false, disposal: 'close', otherPages: 0 }),
    ).toBe(false);
    expect(
      shouldCloseBrowser({ launched: true, disposal: 'close', otherPages: 1 }),
    ).toBe(false);
    expect(
      shouldCloseBrowser({ launched: true, disposal: 'keep', otherPages: 0 }),
    ).toBe(false);
  });
});

describe('withoutOwnTarget', () => {
  it('drops only the tab this call opened, even while it is still listed', () => {
    const listed = [{ id: 'mine' }, { id: 'search' }];
    expect(withoutOwnTarget(listed, 'mine')).toEqual([{ id: 'search' }]);
    expect(withoutOwnTarget(listed, undefined)).toEqual(listed);
  });
});
