import assert from 'node:assert/strict';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
import { signUserToken, verifyUserToken } from '../libs/common/auth';

process.env.AUTH_SECRET = 'unit-test-secret';

test('a signed token yields its user id', () => {
  assert.equal(verifyUserToken(signUserToken('user-1')), 'user-1');
});

test('forged, unsigned, expired and malformed tokens are rejected', () => {
  const bad = [
    jwt.sign({}, 'another-secret', { subject: 'user-1' }),
    jwt.sign({}, '', { algorithm: 'none', subject: 'user-1' }),
    jwt.sign({ exp: 1 }, 'unit-test-secret', { subject: 'user-1' }),
    'not-a-token',
  ];
  for (const token of bad) assert.equal(verifyUserToken(token), null);
});
