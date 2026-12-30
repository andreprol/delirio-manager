'use strict';

jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  readFileSync:  jest.fn(),
  writeFileSync: jest.fn(),
}));
jest.mock('../services/insightEngine', () => ({ restart: jest.fn() }));

const fs      = require('fs');
const express = require('express');
const request = require('supertest');
const insightEngine = require('../services/insightEngine');

const SECRET = 'segredo-123'; // senha de teste da allowlist de tools/dados-sensiveis.cjs
process.env.ADMIN_SECRET = SECRET;

const app = express();
app.use(express.json());
app.use('/api/settings', require('./settings'));

beforeEach(() => {
  jest.clearAllMocks();
  fs.readFileSync.mockReturnValue(JSON.stringify({ autoWake: { enabled: false }, insights: { claude_api_key: 'chave-ficticia' } }));
});

describe('PUT /api/settings', () => {
  const put = (headers, body) => request(app).put('/api/settings').set(headers).send(body);

  it.each([['sem senha', {}], ['senha errada', { 'X-Admin-Secret': 'errado' }]])('401 %s e nada é gravado', async (_l, headers) => {
    expect((await put(headers, { insights: { enabled: false } })).status).toBe(401);
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(insightEngine.restart).not.toHaveBeenCalled();
  });

  it('com a senha certa grava', async () => {
    expect((await put({ 'X-Admin-Secret': SECRET }, { autoWake: { enabled: true } })).status).toBe(200);
    expect(JSON.parse(fs.writeFileSync.mock.calls[0][1]).autoWake.enabled).toBe(true);
  });
});

describe('GET /api/settings', () => {
  it('continua sem senha e não devolve a chave da IA', async () => {
    const res = await request(app).get('/api/settings');
    expect(res.status).toBe(200);
    expect(res.body.insights.hasApiKey).toBe(true);
    expect(res.text).not.toContain('chave-ficticia');
  });
});
