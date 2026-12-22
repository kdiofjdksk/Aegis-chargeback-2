import assert from 'node:assert/strict';
import test from 'node:test';
import { getDisputeTactic } from './dispute-strategy.mjs';

test('fraud reason codes prioritize documented 3DS and order consistency', () => {
  for (const reason of ['10.4 · Fraude', '4837 · Unauthorized']) {
    const tactic = getDisputeTactic(reason);
    assert.match(tactic, /FRAUDE/);
    assert.match(tactic, /3DS/);
    assert.match(tactic, /cohérence/);
    assert.doesNotMatch(tactic, /preuve de livraison/);
  }
});

test('Visa 10.3 asks to confirm the exact context instead of assuming 3DS relevance', () => {
  const tactic = getDisputeTactic('10.3 · Fraud');
  assert.match(tactic, /confirme le libellé exact/);
  assert.match(tactic, /ne présente le 3DS que s’il est documenté et applicable/);
});

test('non-receipt reason codes prioritize delivery and support records, not 3DS', () => {
  for (const reason of ['13.1 · Non reçu', '4853 · Non reçu', 'C08 · Goods not received']) {
    const tactic = getDisputeTactic(reason);
    assert.match(tactic, /MARCHANDISE NON REÇUE/);
    assert.match(tactic, /numéro de suivi/);
    assert.match(tactic, /notifications d’expédition/);
    assert.match(tactic, /SAV/);
    assert.match(tactic, /3DS n’est pas une preuve de livraison/);
  }
});

test('ambiguous and unknown reasons do not receive an invented strategy', () => {
  assert.match(getDisputeTactic('10.4 · Non reçu'), /ambigu ou contradictoire/);
  assert.match(getDisputeTactic('13.2 · Produit différent'), /MOTIF À QUALIFIER/);
});
