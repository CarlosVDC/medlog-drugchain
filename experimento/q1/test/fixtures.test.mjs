// Espera de visibilidade entre peers antes da confirmação auxiliar.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aguardarVisivel, FalhaPreparacao } from '../fixtures.mjs';

test('aguarda até o evento ficar visível para a identidade e registra a espera', async () => {
  let n = 0;
  // Simula visibilidade a partir da terceira consulta.
  const cliente = { identidade: 'ubs-a', get: async () => ({ status: ++n < 3 ? 404 : 200, body: {} }) };
  const pedidos = [];
  await aguardarVisivel(cliente, 'almoxarifado-x', 'visibilidade', pedidos);
  assert.equal(pedidos[0].consultas, 3);
  assert.equal(pedidos[0].status, 200);
});

test('falha a preparação se o evento não aparecer no prazo', async () => {
  // Simula um evento que permanece ausente.
  const cliente = { identidade: 'ubs-a', get: async () => ({ status: 404, body: { error: { code: 'NOT_FOUND' } } }) };
  await assert.rejects(() => aguardarVisivel(cliente, 'almoxarifado-x', 'visibilidade', [], 250), FalhaPreparacao);
});
