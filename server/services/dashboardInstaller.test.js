'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { findDashboardInstaller } = require('./dashboardInstaller');

const setup = (version) => `Delirio Manager Setup ${version}.exe`;

describe('findDashboardInstaller', () => {
  let dir;
  const put = (name, content = '') => fs.writeFileSync(path.join(dir, name), content);
  const putVersions = (...versions) => versions.forEach((v) => put(setup(v)));

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-installer-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('usa a versão anunciada no latest.yml, não o primeiro .exe da pasta', () => {
    putVersions('1.0.100', '1.0.137', '1.0.149');
    put('latest.yml', `version: 1.0.149\nfiles:\n  - url: ${setup('1.0.149')}\npath: ${setup('1.0.149')}\nsha512: abc==\n`);
    expect(findDashboardInstaller(dir)).toBe(setup('1.0.149'));
  });

  it('respeita o latest.yml mesmo com versão maior na pasta (upload ainda não liberado)', () => {
    putVersions('1.0.149', '1.0.150');
    put('latest.yml', `path: ${setup('1.0.149')}\r\nsha512: abc==\r\n`);
    expect(findDashboardInstaller(dir)).toBe(setup('1.0.149'));
  });

  it('aceita path entre aspas', () => {
    putVersions('1.0.100', '1.0.149');
    put('latest.yml', `path: '${setup('1.0.149')}'\n`);
    expect(findDashboardInstaller(dir)).toBe(setup('1.0.149'));
  });

  it.each([
    ['sem latest.yml',                    null],
    ['latest.yml sem path',               'version: 1.0.149\n'],
    ['latest.yml aponta arquivo ausente', `path: ${setup('1.0.200')}\n`],
  ])('%s: cai na maior versão, comparando números e não texto', (_nome, yml) => {
    putVersions('1.0.99', '1.0.149', '1.0.100');
    if (yml) put('latest.yml', yml);
    expect(findDashboardInstaller(dir)).toBe(setup('1.0.149'));
  });

  it('nunca sai da pasta, mesmo com caminho relativo no latest.yml', () => {
    putVersions('1.0.149');
    put('latest.yml', 'path: ../../config.json\n');
    expect(findDashboardInstaller(dir)).toBe(setup('1.0.149'));
  });

  it('pasta sem instalador devolve null', () => {
    put('latest.yml', 'path: x.exe\n');
    expect(findDashboardInstaller(dir)).toBeNull();
  });
});
