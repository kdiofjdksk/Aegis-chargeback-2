const fraudCodes = new Set(['10.3', '10.4', '4837']);
const nonReceiptCodes = new Set(['13.1', '4853', 'C08']);

export function getDisputeTactic(reasonValue) {
  const reason = typeof reasonValue === 'string' ? reasonValue.trim() : '';
  const codes = [...reason.toUpperCase().matchAll(/(?:^|[^A-Z0-9])(10\.3|10\.4|4837|13\.1|4853|C08)(?=$|[^A-Z0-9])/g)]
    .map(match => match[1]);
  const hasFraudCode = codes.some(code => fraudCodes.has(code));
  const hasNonReceiptCode = codes.some(code => nonReceiptCodes.has(code));
  const hasFraudLabel = /\b(?:fraud|fraude|unauthori[sz]ed|non[\s-]*autorisé(?:e|es|s)?)\b/i.test(reason);
  const hasNonReceiptLabel = /non[\s-]*re[çc]u(?:e|es|s)?|not\s+received|goods\s+(?:or\s+services\s+)?not\s+received/i.test(reason);
  const isFraud = hasFraudCode || hasFraudLabel;
  const isNonReceipt = hasNonReceiptCode || hasNonReceiptLabel;

  if (isFraud && isNonReceipt) {
    return 'Motif ambigu ou contradictoire : ne choisis pas de stratégie par défaut. Signale la contradiction dans le diagnostic et demande le code ou libellé exact. N’invente ni règle ni argumentaire dans la lettre.';
  }
  if (codes.includes('10.3')) {
    return 'FRAUDE — code 10.3 fourni : confirme le libellé exact auprès du processeur et n’assimile pas ce code à un motif de fraude à distance. Priorise les éléments de transaction et d’autorisation réellement disponibles et pertinents pour le contexte; ne présente le 3DS que s’il est documenté et applicable. N’invente aucune preuve AVS/CVV, appareil ou adresse.';
  }
  if (isFraud) {
    return 'FRAUDE / TRANSACTION NON AUTORISÉE : priorise le statut 3DS effectivement saisi et la cohérence interne des éléments de commande (numéro, date, montant et réseau). N’affirme une authentification réussie que si le statut fourni le dit explicitement. Le 3DS ne prouve pas à lui seul l’identité du titulaire et n’autorise aucune affirmation sur AVS/CVV, appareil ou adresse en l’absence de ces données.';
  }
  if (isNonReceipt) {
    return 'MARCHANDISE NON REÇUE : priorise la preuve de livraison du transporteur, le numéro de suivi, la date et le statut de livraison, les notifications d’expédition, puis les échanges SAV antérieurs au litige. Affirme une absence de contact SAV uniquement si elle est explicitement établie par les informations fournies. Si statut, notification ou chronologie des contacts manque, marque cette donnée manquante dans l’audit et la checklist et omets l’affirmation de la lettre. Le 3DS n’est pas une preuve de livraison et ne doit pas être présenté comme l’argument central.';
  }
  return 'MOTIF À QUALIFIER : utilise le code et son libellé fournis pour adapter l’analyse. S’ils sont absents ou ne correspondent pas aux catégories connues, ne déduis pas une catégorie ni une règle réseau; indique l’information exacte à confirmer dans l’audit. N’invente aucune priorité probatoire.';
}
