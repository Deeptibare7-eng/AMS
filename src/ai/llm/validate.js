// Strict check of an AI answer against the JSON Schema it was asked to follow. The API already holds
// Claude to the schema; this is the second check on our side, so a malformed answer is refused
// before any of it reaches a page or the database.
//
// Supports the subset the app's schemas use: type (one or a list), anyOf, enum, object properties,
// required and additionalProperties: false, array items, plus minimum / maximum, minLength /
// maxLength and minItems / maxItems when a schema sets them. Returns a list of problems, empty when
// the value fits: ["invoices[0].laptops[1].quantity: expected number or null, got string"].
const MAX_ERRORS = 20;

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function fits(type, v) {
  const t = typeOf(v);
  if (type === 'number') return t === 'number' || t === 'integer';
  return t === type;
}

function check(schema, v, at, errors) {
  if (errors.length >= MAX_ERRORS || !schema || typeof schema !== 'object') return;
  const where = at || '(answer)';
  if (Array.isArray(schema.anyOf)) {
    const ok = schema.anyOf.some(s => { const e = []; check(s, v, at, e); return e.length === 0; });
    if (!ok) {
      const types = schema.anyOf.map(s => s.type || 'value').join(' or ');
      errors.push(`${where}: expected ${types}, got ${typeOf(v)}`);
    }
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(t => fits(t, v))) { errors.push(`${where}: expected ${types.join(' or ')}, got ${typeOf(v)}`); return; }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(x => x === v)) {
    errors.push(`${where}: ${JSON.stringify(v)} is not one of ${schema.enum.map(x => JSON.stringify(x)).join(', ')}`);
    return;
  }
  const t = typeOf(v);
  if ((t === 'number' || t === 'integer')) {
    if (typeof schema.minimum === 'number' && v < schema.minimum) errors.push(`${where}: below ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && v > schema.maximum) errors.push(`${where}: above ${schema.maximum}`);
  }
  if (t === 'string') {
    if (typeof schema.minLength === 'number' && v.length < schema.minLength) errors.push(`${where}: shorter than ${schema.minLength}`);
    if (typeof schema.maxLength === 'number' && v.length > schema.maxLength) errors.push(`${where}: longer than ${schema.maxLength}`);
  }
  if (t === 'array') {
    if (typeof schema.minItems === 'number' && v.length < schema.minItems) errors.push(`${where}: fewer than ${schema.minItems} items`);
    if (typeof schema.maxItems === 'number' && v.length > schema.maxItems) errors.push(`${where}: more than ${schema.maxItems} items`);
    if (schema.items) v.forEach((x, i) => check(schema.items, x, `${at}[${i}]`, errors));
  }
  if (t === 'object') {
    const props = schema.properties || {};
    for (const k of schema.required || []) if (!(k in v)) errors.push(`${at ? at + '.' : ''}${k}: missing`);
    for (const [k, x] of Object.entries(v)) {
      const key = at ? `${at}.${k}` : k;
      if (props[k]) check(props[k], x, key, errors);
      else if (schema.additionalProperties === false) errors.push(`${key}: not expected`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') check(schema.additionalProperties, x, key, errors);
    }
  }
}

function validate(schema, value) {
  const errors = [];
  check(schema, value, '', errors);
  return errors;
}

module.exports = { validate };
