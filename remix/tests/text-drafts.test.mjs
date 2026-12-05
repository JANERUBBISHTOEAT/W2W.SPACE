import test from "node:test";
import { storageCases } from "./share-storage-helper.mjs";

test("new text drafts can be cancelled without deleting saved text", { timeout: 60000 }, async (t) => {
  const run = await storageCases(t);
  await t.test("cancel releases the draft and token, and a new share can reuse the code", () => run(`
    const crypto = require('node:crypto');
    const original = crypto.randomInt;
    crypto.randomInt = minimum => minimum;
    try {
      const draft = await createTextShare(undefined, {draft:true});
      assert.equal(draft.draft, true);
      assert.equal(draft.token, '0');
      assert.equal((await accessTextShare(draft.id)).draft, true, 'viewing does not save the draft');
      assert.equal((await resolveToken(draft.token, true)).share.draft, true);
      assert.equal(await cancelTextDraft(draft.id), true);
      assert.equal(await getTextShare(draft.id), null);
      assert.equal(await redis.get(tokenKey(draft.token)), null);
      assert.equal(await resolveToken(draft.token), null);
      assert.equal(await cancelTextDraft(draft.id), false, 'cancel is idempotent');
      assert.equal(await editTextShare(draft.id, 'late save'), null);
      assert.equal(await accessTextShare(draft.id), null);
      const replacement = await createTextShare('replacement');
      assert.equal(replacement.token, draft.token);
      assert.notEqual(replacement.id, draft.id);
      assert.equal((await resolveToken(draft.token)).share.id, replacement.id);
      assert.equal(await cancelTextDraft(draft.id), false);
      assert.equal((await resolveToken(replacement.token)).share.id, replacement.id);
    } finally { crypto.randomInt = original; }
  `));
  await t.test("saving unchanged content commits a draft and stale cancel preserves it", () => run(`
    const draft = await createTextShare(undefined, {draft:true});
    const saved = await editTextShare(draft.id, draft.content);
    assert.equal(saved.id, draft.id);
    assert.equal(saved.token, draft.token);
    assert.equal(saved.content, draft.content);
    assert.equal('draft' in saved, false);
    assert.deepEqual(Object.keys(saved).sort(), ['content','id','lastAccessedAt','revision','token']);
    const before = await redis.get(key('text', saved.id));
    assert.equal(await cancelTextDraft(saved.id), false);
    assert.equal(await redis.get(key('text', saved.id)), before);
    assert.equal((await resolveToken(saved.token)).share.id, saved.id);
    const legacy = await createTextShare('existing saved text');
    assert.equal('draft' in legacy, false);
    assert.equal(await cancelTextDraft(legacy.id), false);
    assert.equal((await getTextShare(legacy.id)).content, legacy.content);
  `));
  await t.test("save and cancel are atomic in either execution order", () => run(`
    for (const cancelFirst of [true, false]) {
      const draft = await createTextShare('racing draft', {draft:true});
      const operations = cancelFirst
        ? [cancelTextDraft(draft.id), editTextShare(draft.id, 'saved in another tab')]
        : [editTextShare(draft.id, 'saved in another tab'), cancelTextDraft(draft.id)];
      const results = await Promise.all(operations);
      const cancelled = results[cancelFirst ? 0 : 1];
      const saved = results[cancelFirst ? 1 : 0];
      if (cancelFirst) {
        assert.equal(cancelled, true);
        assert.equal(saved, null);
        assert.equal(await getTextShare(draft.id), null);
        assert.equal(await resolveToken(draft.token), null);
        assert.equal(await editTextShare(draft.id, 'late retry'), null);
      } else {
        assert.equal(cancelled, false);
        assert.equal(saved.content, 'saved in another tab');
        assert.equal('draft' in saved, false);
        assert.equal((await resolveToken(draft.token)).share.id, draft.id);
        assert.equal(await cancelTextDraft(draft.id), false);
      }
    }
  `));
  await t.test("cancel never deletes a token alias pointing to another share", () => run(`
    const draft = await createTextShare(undefined, {draft:true});
    const foreign = await publishShare({magnet:'magnet:?xt=urn:btih:' + 'c'.repeat(40)});
    const mapping = JSON.stringify({kind:'file', id:foreign.id});
    await redis.set(tokenKey(draft.token), mapping, 'EX', 60);
    assert.equal(await cancelTextDraft(draft.id), true);
    assert.equal(await getTextShare(draft.id), null);
    assert.equal(await redis.get(tokenKey(draft.token)), mapping);
    assert.equal((await getShare(foreign.id)).id, foreign.id);
    assert.equal((await resolveToken(foreign.token)).share.id, foreign.id);
    assert.equal(await cancelTextDraft('not-an-id'), false);
  `));
});

test("a custom text title survives reload and does not change the body or token", async (t) => {
  const run = await storageCases(t);
  await run(`
    const body = '# Body title\\n\\nunchanged content';
    const text = await createTextShare(body);
    assert.equal(text.title, undefined);
    const renamed = await editTextShare(text.id, body, '  ECE WEB PRE  ');
    assert.equal(renamed.title, 'ECE WEB PRE');
    assert.equal(renamed.id, text.id);
    assert.equal(renamed.token, text.token);
    assert.equal(renamed.content, body);
    assert.equal((await getTextShare(text.id)).title, 'ECE WEB PRE');
    assert.equal((await resolveToken(text.token)).share.title, 'ECE WEB PRE');
    assert.equal((await accessTextShare(text.id)).title, 'ECE WEB PRE');
    assert.equal((await editTextShare(text.id, body + '!')).title, 'ECE WEB PRE');
    assert.equal((await editTextShare(text.id, body, '')).title, undefined);
    await assert.rejects(async () => editTextShare(text.id, body, 'x'.repeat(81)), /Invalid text title/);
    assert.equal((await getTextShare(text.id)).content, body);
  `);
});

test("body revisions reject stale writers and metadata patches preserve newer content", async (t) => {
  const run = await storageCases(t);
  await run(`
    const original = await createTextShare('old');
    const updated = await editTextShare(original.id, 'new', undefined, undefined, '0');
    assert.ok(updated.contentVersion);
    assert.equal(updated.revision, 1);
    const renamed = await editTextShare(original.id, undefined, 'renamed', undefined, '0');
    assert.equal(renamed.content, 'new');
    assert.equal(renamed.contentVersion, updated.contentVersion);
    assert.equal(renamed.revision, 2);
    const reformatted = await editTextShare(original.id, undefined, undefined, 'python');
    assert.equal(reformatted.revision, 3);
    assert.equal(reformatted.contentVersion, updated.contentVersion);
    assert.equal((await accessTextShare(original.id)).revision, 3);
    await assert.rejects(() => editTextShare(original.id, 'stale', undefined, undefined, '0'), /changed/);
    assert.equal((await getTextShare(original.id)).content, 'new');
    assert.equal((await getTextShare(original.id)).revision, 3);
    assert.equal((await editTextShare(original.id, '', undefined, undefined, updated.contentVersion)).content, '');
  `);
});

test("legacy v2 data upgrades on touch and subsequent touches renew without setting the full record", async (t) => {
  const run = await storageCases(t);
  await run(`
    const body = 'x'.repeat(1024 * 1024);
    const existing = await createTextShare(body);
    const recordKey = key('text', existing.id);
    const legacy = { content: body, id: existing.id, token: existing.token, lastAccessedAt: '2020-01-01T00:00:00.000Z' };
    await redis.set(recordKey, JSON.stringify(legacy), 'PX', 5000);
    await redis.pexpire(tokenKey(existing.token), 5000);
    assert.deepEqual(await resolveToken(existing.token, false, true), {type:'text', share:{id:existing.id}});
    assert.equal(await redis.get(recordKey), JSON.stringify(legacy), 'inspection cannot migrate or touch');
    assert.equal(await utilities.touchTextShare(existing.id), true);
    const commandCount = async (name) => {
      const stats = await redis.info('commandstats');
      return Number(stats.split('cmdstat_' + name + ':calls=')[1]?.split(',')[0] || 0);
    };
    const writes = await commandCount('set');
    await wait(5);
    assert.deepEqual(await resolveToken(existing.token, true, true), {type:'text', share:{id:existing.id}});
    assert.equal(await commandCount('set'), writes, 'touch must not rewrite the complete value or token');
    const updated = JSON.parse(await redis.get(recordKey));
    assert.equal(updated.content, body);
    assert.equal(updated.token, existing.token);
    assert(updated.lastAccessedAt > legacy.lastAccessedAt);
    assert(Math.abs(await redis.pttl(recordKey) - await redis.pttl(tokenKey(existing.token))) < 50);
  `);
});

test("copy verification checks the record and current token alias without renewing either", async (t) => {
  const run = await storageCases(t);
  await run(`
    const text = await createTextShare("Only this document");
    const other = await createTextShare("Another document");
    const file = await publishShare({ magnet: "magnet:?xt=urn:btih:" + "c".repeat(40) });
    const alias = tokenKey(text.token);
    const document = key("text", text.id);
    await redis.pexpire(alias, 60000);
    await redis.pexpire(document, 60000);
    const lifetime = await redis.pttl(document);
    assert.equal(await utilities.verifyShareToken("text", text.id, text.token), true);
    assert.equal(await utilities.verifyShareToken("file", file.id, file.token), true);
    assert((await redis.pttl(document)) <= lifetime);
    assert((await redis.pttl(alias)) <= 60000);
    assert.equal(await utilities.verifyShareToken("text", text.id, other.token), false);
    await redis.set(alias, JSON.stringify({ kind: "text", id: other.id }));
    assert.equal(await utilities.verifyShareToken("text", text.id, text.token), false);
    // Neither an inconsistently reassigned alias nor an expired record can verify.
    assert.equal(await utilities.verifyShareToken("text", other.id, text.token), false);
    await redis.del(tokenKey(file.token));
    assert.equal(await utilities.verifyShareToken("file", file.id, file.token), false);
    await redis.del(key("text", other.id));
    assert.equal(await utilities.verifyShareToken("text", other.id, other.token), false);
  `);
});
