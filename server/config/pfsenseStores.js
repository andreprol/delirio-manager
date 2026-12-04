'use strict';

// server/config/pfsenseStores.js — mapa loja -> domínio do pfSense.
// Nomes canônicos batem com os já usados em zamak.js (DEFAULT_STORE_MAP) e
// freshdesk.js, pra não criar um terceiro vocabulário de loja no sistema.
// Confirmado 04/12/2026 (ver memória project_delirio_infra +
// project_delirio_smartplugs_relogios): mesmo login admin em todas, senha em
// PFSENSE_ADMIN_PASS (env/Key Vault), nunca aqui.

const PFSENSE_STORES = [
  { key: 'assembleia',          name: 'Assembleia',          domain: 'ass.delirio.com.br:50100' },
  { key: 'citta',               name: 'Città',               domain: 'cit.delirio.com.br:50100' },
  { key: 'barra_shopping',      name: 'Barra Shopping',      domain: 'bshop.delirio.com.br:50100' },
  { key: 'metropolitano',       name: 'Metropolitano',       domain: 'metro.delirio.com.br:50100' },
  { key: 'gavea',                name: 'Gávea',                domain: 'gav.delirio.com.br:50100' },
  { key: 'ipanema',             name: 'Ipanema',             domain: 'ipa.delirio.com.br:50100' },
  { key: 'rio_sul',             name: 'Rio Sul',             domain: 'rsul.delirio.com.br:50100' },
  { key: 'tijuca',              name: 'Tijuca',              domain: 'tij.delirio.com.br:50100' },
  { key: 'escritorio_central',  name: 'Escritório Central',  domain: 'ec.delirio.com.br:50100' },
  { key: 'niteroi_plaza',       name: 'Niterói Plaza',       domain: 'plaza.delirio.com.br:50100' },
];

function getStoreByKey(key) {
  return PFSENSE_STORES.find((s) => s.key === key) || null;
}

function getStoreByName(name) {
  return PFSENSE_STORES.find((s) => s.name === name) || null;
}

module.exports = { PFSENSE_STORES, getStoreByKey, getStoreByName };
