'use strict';

const { clientIp } = require('./clientIp');

const mk = (remoteAddress, xff) => ({
  socket: { remoteAddress },
  headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
});

describe('clientIp', () => {
  test.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])('loopback %s usa o ultimo item do XFF', (lo) => {
    expect(clientIp(mk(lo, '1.2.3.4, 9.9.9.9'))).toBe('9.9.9.9');
  });
  test('loopback sem XFF devolve o proprio endereco', () => {
    expect(clientIp(mk('127.0.0.1'))).toBe('127.0.0.1');
  });
  test('origem nao-loopback ignora XFF', () => {
    expect(clientIp(mk('200.1.1.1', '9.9.9.9'))).toBe('200.1.1.1');
  });
});
