// The one AI gateway (src/ai/aiService.js) with a fake Claude (no API key, no cost): feature switches,
// a missing key, the strict check of structured answers, the usage log (tokens, cost, errors; never
// the key), and the schema validator on its own.
// The gateway tests need a test database: node tools/setup-test-db.js (skipped without one).
const env = require('./helpers/testDb');
const test = require('node:test');
const assert = require('node:assert/strict');

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['vendor', 'total', 'tags', 'kind'],
  properties: {
    vendor: { type: 'string' },
    total: { anyOf: [{ type: 'number' }, { type: 'null' }] },
    tags: { type: 'array', items: { type: 'string' } },
    kind: { type: 'string', enum: ['laptop', 'other'] }
  }
};
const GOOD = { vendor: 'AIS Vendor', total: 1200.5, tags: ['AB12345'], kind: 'laptop' };

// ---------------- validator (offline) ----------------
test('schema validator: accepts what fits, names what does not', () => {
  const { validate } = require('../src/ai/llm/validate');
  assert.deepEqual(validate(SCHEMA, GOOD), []);
  assert.deepEqual(validate(SCHEMA, { ...GOOD, total: null }), [], 'nullable number');
  assert.deepEqual(validate(SCHEMA, { ...GOOD, total: 3 }), [], 'an integer is a number');
  const errs = validate(SCHEMA, { vendor: 7, total: '1200', tags: ['A', 2], kind: 'phone', extra: true });
  assert.ok(errs.some(e => /^vendor: expected string/.test(e)), errs.join(' | '));
  assert.ok(errs.some(e => /^total: expected number or null/.test(e)));
  assert.ok(errs.some(e => /^tags\[1\]: expected string/.test(e)));
  assert.ok(errs.some(e => /^kind: "phone" is not one of/.test(e)));
  assert.ok(errs.some(e => /^extra: not expected/.test(e)));
  assert.ok(validate(SCHEMA, { vendor: 'x', total: 1, tags: [] }).some(e => /^kind: missing/.test(e)));
  assert.ok(validate(SCHEMA, 'text').length === 1, 'not an object');
  assert.ok(validate({ type: 'integer' }, 2.5).length === 1, '2.5 is not an integer');
  assert.ok(validate({ type: 'string', maxLength: 3 }, 'abcd').length === 1);
  assert.ok(validate({ type: 'array', maxItems: 1, items: { type: 'string' } }, ['a', 'b']).length === 1);

  // The app's real schemas: a well-formed invoice answer passes, a broken one does not.
  const { INVOICE_SCHEMA } = require('../src/ai/automation/documents');
  const laptop = { description: 'X', brand: 'Dell', model_name: 'XPS 13', model_number: 'DX13260', quantity: 1, unit_price: 100, tax: null, line_total: 100,
    warranty_months: 12, warranty_text: '', processor: '', cores: null, ram_gb: 16, storage: '', os: '', service_tags: ['ABC1234'], confidence: 0.9, unsure: [] };
  const invoice = { document_type: 'invoice', notes: '', invoices: [{ vendor: 'Dell', invoice_number: '1', invoice_date: '2026-01-01', po_number: '', order_number: '',
    currency: 'USD', subtotal: 100, tax_total: null, grand_total: 100, confidence: 0.9, unsure: [], laptops: [laptop],
    other_lines: [{ description: 'Support', kind: 'service', quantity: 1, line_total: 10, for_laptop: 0 }] }] };
  assert.deepEqual(validate(INVOICE_SCHEMA, invoice), []);
  const broken = JSON.parse(JSON.stringify(invoice));
  broken.invoices[0].laptops[0].quantity = 'two';
  broken.invoices[0].other_lines[0].kind = 'hardware';
  const be = validate(INVOICE_SCHEMA, broken);
  assert.ok(be.some(e => e.startsWith('invoices[0].laptops[0].quantity')), be.join(' | '));
  assert.ok(be.some(e => e.startsWith('invoices[0].other_lines[0].kind')));
});

// ---------------- the gateway ----------------
function fakeClaude() {
  const calls = [];
  const state = { reply: GOOD, text: 'OK', error: null };
  const respond = async body => {
    calls.push(body);
    if (state.error) throw state.error;
    const structured = body.output_config && body.output_config.format;
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: structured ? JSON.stringify(state.reply) : state.text }],
      usage: { input_tokens: 1000, output_tokens: 200 } };
  };
  const stream = body => ({ finalMessage: () => respond(body) });
  return { calls, state, client: { messages: { stream }, beta: { messages: { stream } } } };
}

test('aiService: switches, missing key, strict answers and the usage log', async t => {
  const why = await env.unavailable();
  if (why) return t.skip(why);
  const db = require('../src/core/db');
  const settings = require('../src/services/settingsService');
  const claude = require('../src/ai/llm/claude');
  const ai = require('../src/ai/aiService');
  const user = await env.ensureUser({ email: 'ais-admin@hams.test', name: 'AIS Admin', role: 'super_admin', password: 'Ais-Test-Pass-2026!' });
  const fake = fakeClaude();
  const clean = async () => {
    await db.run('DELETE FROM ai_usage_log WHERE user_id = $1', [user.id]);
    await db.run(`DELETE FROM settings WHERE group_key = 'ai' AND setting_key LIKE 'feature_%'`);
    await settings.loadSettings();
  };
  claude._setClient(fake.client);
  await clean();
  t.after(async () => {
    claude._setClient(null);
    await clean();
    await db.run('DELETE FROM user_roles WHERE user_id = $1', [user.id]);
    await db.run('DELETE FROM users WHERE id = $1', [user.id]);
    await db.pool.end();
  });
  const logRows = () => db.query('SELECT * FROM ai_usage_log WHERE user_id = $1 ORDER BY id', [user.id]);
  const ask = () => ai.extractJson('invoice', { system: 'Read it.', content: [{ type: 'text', text: 'invoice' }], schema: SCHEMA }, { userId: user.id });

  await t.test('every feature is on by default and ready with a key', async () => {
    const all = await ai.statuses();
    assert.deepEqual(all.map(s => s.feature), Object.keys(ai.FEATURES));
    assert.ok(all.every(s => s.enabled && s.ready && s.reason === null));
    await assert.rejects(() => ai.status('nope'), /Unknown AI feature/);
  });

  await t.test('a structured answer is checked, returned and logged', async () => {
    const r = await ask();
    assert.deepEqual(r.data, GOOD);
    assert.equal(fake.calls.length, 1);
    const [row] = await logRows();
    assert.equal(row.feature, 'invoice');
    assert.equal(row.ok, true);
    assert.equal(row.input_tokens, 1000);
    assert.equal(row.output_tokens, 200);
    assert.equal(row.model, 'claude-opus-5-5');
    assert.ok(Number(row.cost_usd) > 0, 'cost from the token counts');
    assert.ok(row.duration_ms >= 0);
  });

  await t.test('an answer that does not fit the schema is refused', async () => {
    fake.state.reply = { ...GOOD, total: 'twelve hundred', extra: 1 };
    await assert.rejects(ask, e => e instanceof ai.AiError && e.code === 'schema');
    fake.state.reply = GOOD;
    const row = (await logRows()).at(-1);
    assert.equal(row.ok, false);
    assert.equal(row.error_code, 'schema');
    assert.match(row.error_message, /total: expected number or null/);
  });

  await t.test('a switched-off feature never calls Claude', async () => {
    const before = fake.calls.length;
    const rows = (await logRows()).length;
    await ai.setEnabled('invoice', false, user.id);
    const st = await ai.status('invoice');
    assert.equal(st.enabled, false);
    assert.equal(st.ready, false);
    assert.match(st.reason, /Invoice Extraction is switched off/);
    await assert.rejects(ask, e => e.code === 'off');
    assert.equal(fake.calls.length, before, 'no request sent');
    assert.equal((await logRows()).length, rows, 'nothing to log');
    assert.equal((await ai.status('recycle')).ready, true, 'other features unaffected');
    await ai.setEnabled('invoice', true, user.id);
    assert.equal((await ai.status('invoice')).ready, true);
  });

  await t.test('no key: a plain message, no request', async () => {
    claude._setClient(null);
    const saved = { key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN };
    delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_AUTH_TOKEN;
    try {
      const st = await ai.status('invoice');
      assert.equal(st.configured, false);
      assert.match(st.reason, /ANTHROPIC_API_KEY/);
      await assert.rejects(ask, e => e.code === 'not_configured');
      await assert.rejects(() => ai.ping({ userId: user.id }), e => e.code === 'not_configured');
    } finally {
      if (saved.key !== undefined) process.env.ANTHROPIC_API_KEY = saved.key;
      if (saved.token !== undefined) process.env.ANTHROPIC_AUTH_TOKEN = saved.token;
      claude._setClient(fake.client);
    }
  });

  await t.test('errors are logged without anything that looks like a key', async () => {
    fake.state.error = new Error('upstream said sk-ant-api03-ABCdef_123-xyz is not valid');
    await assert.rejects(ask);
    fake.state.error = null;
    const row = (await logRows()).at(-1);
    assert.equal(row.ok, false);
    assert.ok(!/sk-ant-/.test(row.error_message), row.error_message);
    assert.match(row.error_message, /\[redacted\]/);
  });

  await t.test('plain text, the connection test and the usage summary', async () => {
    fake.state.text = '- one\n- two';
    const w = await ai.write('insights', { system: 'Brief.', prompt: '{}', maxTokens: 100, effort: 'low' }, { userId: user.id });
    assert.equal(w.text, '- one\n- two');
    fake.state.text = 'OK';
    assert.deepEqual(await ai.ping({ userId: user.id }), { ok: true, model: 'claude-opus-5-5' });
    const feats = (await logRows()).map(r => r.feature);
    assert.ok(feats.includes('insights') && feats.includes('settings'));
    const u = await ai.usage(30);
    const inv = u.features.find(f => f.feature === 'invoice');
    assert.ok(inv && inv.calls >= 3 && inv.ok >= 1 && inv.failed >= 2);
    assert.ok(u.last_error && u.last_error.error_message);
  });
});
