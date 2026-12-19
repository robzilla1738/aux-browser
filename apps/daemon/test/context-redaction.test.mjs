import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fieldRule, REDACTED, redactValueShapes} from '../src/context-awareness/redaction.ts';

test('fields: password, a one-time-code or card field, or one labelled as a secret, is never recorded; a plain or phone field is', () => {
  assert.equal(fieldRule({inputType: 'password'}), 'input-type:password');
  assert.equal(fieldRule({inputType: 'tel'}), null, 'a phone number is not a secret by its type');
  assert.equal(fieldRule({inputType: 'tel', autocomplete: 'one-time-code'}), 'autocomplete:one-time-code', 'a code typed into a tel field still is');
  for (const label of ['Client secret', 'client_secret', 'SecretKey']) assert.equal(fieldRule({inputType: 'text', label}), 'field-label:secret', label);
  assert.equal(fieldRule({inputType: 'text', label: 'Secretary'}), null, 'a whole word, not a substring');
  assert.equal(fieldRule({inputType: 'text', autocomplete: 'section-1 one-time-code'}), 'autocomplete:one-time-code');
  assert.equal(fieldRule({autocomplete: 'cc-number'}), 'autocomplete:cc-number');
  for (const [label, rule] of [['CVV', 'cvv'], ['Card number', 'card number'], ['Verification code', 'code'], ['Your PIN', 'pin'], ['Social Security number', 'social security'], ['Recovery code', 'code']])
    assert.equal(fieldRule({inputType: 'text', label}), `field-label:${rule}`, label);
  for (const label of ['Promo code', 'Zip code', 'Search', 'Email']) assert.equal(fieldRule({inputType: 'text', label}), null, label);
});

test('each value shape is replaced and named; the rest of the value is kept', () => {
  const cases = [
    ['token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123 ok', 'jwt'],
    ['key AKIAABCDEFGHIJKLMNOP here', 'aws-access-key'],
    ['sk-proj-abcdefghijklmnop1234', 'api-key'],
    ['github_pat_11ABCDEFG0123456789abcdef', 'api-key'],
    ['xoxb-1234567890-abcdef', 'slack-token'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEow…', 'private-key-block'],
    ['CVV: 123', 'labeled-secret'],
    ['password=hunter2hunter2', 'labeled-secret'],
    ['Your verification code 482-913', 'otp-numeric'],
    ['482913 is your code', 'otp-numeric-reverse'],
    ['card 4111 1111 1111 1111 on file', 'payment-card'],
  ];
  for (const [text, rule] of cases) {
    const result = redactValueShapes(text);
    assert.ok(result.text.includes(REDACTED), text);
    assert.equal(result.rule, rule, text);
  }
  assert.equal(redactValueShapes('Pay with 4111111111111111 then AKIAABCDEFGHIJKLMNOP').rule, 'aws-access-key+payment-card', 'rules joined by +');
  assert.equal(redactValueShapes('card 4111 1111 1111 1111 on file').text, `card ${REDACTED} on file`);
});

test('a ZIP code, an error code, a building or project code and a number that passes Luhn without a card network\'s prefix are kept', () => {
  for (const text of ['zip code 94110', 'error code 5012', 'order 12345678', 'status code 404', 'area code 4155', 'building code 2026', 'project code 48151', 'tracking 9400 1000 0000 0000 0000 00', 'order 1000000000009'])
    assert.deepEqual(redactValueShapes(text), {text, rule: null}, text);
  assert.equal(redactValueShapes('Your code: 481516').rule, 'otp-numeric', 'a code the text calls yours still is one');
});
