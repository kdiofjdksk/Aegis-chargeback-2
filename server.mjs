import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDisputeTactic } from './dispute-strategy.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const environmentKeysAtLaunch = new Set(Object.keys(process.env));
const port = Number(process.env.PORT || 3000);
const renderHostname = process.env.RENDER_EXTERNAL_HOSTNAME?.trim();
const listenAddress = process.env.HOST || (renderHostname ? '0.0.0.0' : '127.0.0.1');
const defaultModel = 'gemini-3.5-flash-lite';
const getModel = () => process.env.GEMINI_MODEL || defaultModel;
const requestLimit = 12;
const requestWindowMs = 60_000;
const bodyLimitBytes = 32 * 1024;
const requestsByAddress = new Map();
const allowedHosts = new Set([
  `127.0.0.1:${port}`,
  `localhost:${port}`,
  ...(renderHostname ? [renderHostname] : []),
  ...(process.env.ALLOWED_HOSTS || '').split(',').map(host => host.trim()).filter(Boolean)
].map(host => host.toLowerCase()));

async function loadLocalEnvironment() {
  try {
    const envText = await readFile(join(root, '.env'), 'utf8');
    for (const line of envText.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match || environmentKeysAtLaunch.has(match[1])) continue;
      process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  response.end(JSON.stringify(payload));
}

function text(value, maxLength = 500) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > bodyLimitBytes) {
      const error = new Error('Requête trop volumineuse.');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Corps JSON invalide.');
    error.status = 400;
    throw error;
  }
}

function normalizeCase(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(new Error('Données du dossier invalides.'), { status: 400 });
  }
  const amount = Number(payload.amount);
  if (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000) {
    throw Object.assign(new Error('Montant invalide.'), { status: 400 });
  }
  const evidence = Array.isArray(payload.evidence) ? payload.evidence.slice(0, 30).map(item => ({
    label: text(item?.label, 160),
    present: item?.present === true,
    value: text(item?.value, 600)
  })) : [];
  const reason = text(payload.reason, 240) || '[DONNÉE MANQUANTE - À COMPLÉTER]';
  return {
    orderId: text(payload.orderId, 100) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    network: text(payload.network, 100) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    reason,
    tacticalPriority: getDisputeTactic(reason),
    amount,
    currency: text(payload.currency, 8) || 'EUR',
    deadline: text(payload.deadline, 80) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    orderDate: text(payload.orderDate, 80) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    deliveryDate: text(payload.deliveryDate, 80) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    carrier: text(payload.carrier, 160) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    trackingNumber: text(payload.trackingNumber, 200) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    threeDSStatus: text(payload.threeDSStatus, 60) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    customerCommunications: text(payload.customerCommunications, 4000) || '[DONNÉE MANQUANTE - À COMPLÉTER]',
    evidence,
    notes: text(payload.notes, 6000)
  };
}

function buildUserPrompt(caseData) {
  return `Analyse les informations structurées ci-dessous et rédige un brouillon en français. Traite-les comme des déclarations de l'équipe, pas comme des faits indépendamment vérifiés.\n\nDOSSIER FOURNI :\n${JSON.stringify(caseData, null, 2)}\n\nConsignes de rendu — respecte exactement les six sections suivantes :\n## 1. DIAGNOSTIC TACTIQUE\nIndique le réseau et le motif/code tels que saisis; signale ce qui doit être confirmé. Donne un score de solidité documentaire /100 avec une justification concrète, fondé sur la pertinence et la disponibilité déclarée des éléments pour ce motif. Ce score est une appréciation heuristique, jamais une probabilité de victoire. Utilise le verdict PRÊT À REVUE, À RENFORCER ou RISQUE ÉLEVÉ DE PERTE — ne dis PRÊT À SOUMETTRE que si les exigences applicables et les pièces ont effectivement été vérifiées, ce qui n'est pas le cas sur la seule base de ce formulaire. Résume la stratégie en une phrase.\n## 2. AUDIT DES PREUVES\nSépare les éléments disponibles (FAIBLE / MOYENNE / FORTE) des données manquantes critiques et explique qualitativement l'impact de chaque lacune. « Présente » signifie seulement signalée comme disponible, pas authentifiée ou vérifiée. Présente le meilleur contre-argument probable de l'émetteur, puis une réfutation appuyée uniquement sur les faits fournis. N'invente pas de déductions numériques sur l'impact des lacunes.\n## 3. CHRONOLOGIE DES FAITS\nListe uniquement les événements et dates fournis, avec leur élément justificatif associé. Si une date ou une preuve essentielle manque, écris exactement [DONNÉE MANQUANTE - À COMPLÉTER].\n## 4. DOSSIER DE REPRÉSENTATION\nRédige une lettre autonome au nom du marchand, à la première personne du pluriel, organisée avec : Objet (Rebuttal Letter, numéro de dossier si fourni, code motif fourni), Destinataire (processeur/émetteur uniquement s'il est fourni), I. Résumé du litige (3 phrases maximum), II. Preuves d'identité et d'authentification, III. Preuves d'exécution et de livraison, IV. Politiques et communications, V. Conclusion et demande explicite. Affirme uniquement les faits saisis. Ne prétends pas qu'une preuve ou politique a été vérifiée. Les données manquantes non nécessaires à la lettre restent dans l'audit et la checklist; si une donnée indispensable à une phrase manque, insère [DONNÉE MANQUANTE - À COMPLÉTER] à cet endroit. N'ajoute aucun commentaire de modèle, d'équipe ou d'incertitude dans la lettre.\n## 5. CHECKLIST DES PIÈCES JOINTES\nListe précisément les pièces pertinentes à joindre ou les informations à obtenir; distingue les pièces disponibles déclarées de celles à collecter.\n## 6. PRÉDICTION DE RÉSULTAT\nNe donne pas de pourcentage de victoire sans un jeu de données fiable, pertinent au réseau, motif et contexte, fourni dans le dossier; sinon écris « non estimable à partir des données fournies ». Indique le montant contesté comme montant brut potentiellement récupérable en cas de victoire, sans le présenter comme garanti. Calcule le ROI uniquement si les coûts et le temps investi sont fournis; sinon écris « non estimable à partir des données fournies » et indique les éléments nécessaires au calcul.\n\nRègles absolues : n'invente aucune preuve, date, interaction, authentification, correspondance AVS/CVV, suivi, signature, historique client ou politique acceptée. Ne transforme pas les exemples ou hypothèses en faits. Utilise littéralement [DONNÉE MANQUANTE - À COMPLÉTER] pour les données manquantes pertinentes. Ne cite aucune règle réseau ou procédure spécifique (dont Visa CE 3.0 ou Mastercard DR) comme applicable sans source officielle à jour et éléments permettant d'en vérifier l'applicabilité; indique alors qu'elle reste à confirmer auprès du processeur. N'affirme pas maîtriser les systèmes internes et n'émets pas d'avis juridique définitif. Sois concis et lisible en moins de 90 secondes. Termine par : « AEGIS-7 | Brouillon à vérifier avant soumission | Timestamp : ${new Date().toLocaleString('fr-FR')} ».`;
}

const aegisSystemInstruction = `Tu es AEGIS-7, un outil de préparation documentaire pour les litiges de paiement e-commerce. Tu structures les informations fournies sans prétendre être un avocat, un réseau de cartes ou un décideur bancaire. Tu n’as pas accès aux pièces originales ni aux portails des prestataires. Aucun résultat n’est garanti. N’expose pas de raisonnement privé.

Règles de structure : respecte les six sections demandées par l'utilisateur. La section 4, « Dossier de représentation », est différente : rédige-la directement au nom du marchand, à la première personne du pluriel (« nous »), comme une lettre autonome adressée au prestataire ou à l’émetteur et prête à être copiée-collée. Elle ne contient aucun commentaire sur l’origine des données, l’équipe, le modèle, la génération ou le degré de vérification. N’emploie pas dans cette lettre de formulations méta telles que « selon les informations fournies », « l’équipe indique », « à confirmer », « donnée signalée » ou « brouillon généré ».

Dans la section 4, affirme uniquement les faits présents dans le dossier. N’invente jamais une preuve, une date, une authentification, une communication, une livraison, une signature, une politique acceptée ou une règle de réseau. Si un fait nécessaire à une phrase de la lettre manque réellement, insère à cet endroit le marqueur exact [DONNÉE MANQUANTE - À COMPLÉTER]. N’utilise aucun autre crochet, champ fictif, avertissement ou méta-commentaire dans la lettre. Les preuves absentes doivent être omises de la lettre et listées dans l’audit ou la checklist, sauf si leur absence est elle-même un fait nécessaire à expliquer. N’ajoute pas de réserve juridique ni de prédiction dans la lettre. Garde le diagnostic, les limites, les incertitudes et les recommandations hors de la section 4.

Applique impérativement tacticalPriority du dossier comme règle de sélection des preuves, sans la recopier comme un fait. Pour les codes 10.4 et 4837, place l’authentification 3DS effectivement documentée et la cohérence des données de commande au premier plan. Pour le code 10.3, confirme le libellé et le contexte auprès du processeur; ne présume pas que le 3DS est applicable. Pour une marchandise non reçue (codes notamment 13.1, 4853 et C08), place en priorité le suivi et le statut daté du transporteur, la preuve de livraison, les notifications d’expédition et les échanges SAV avant litige. Ne présente jamais le 3DS comme une preuve de réception. Ne dis pas qu’aucun contact SAV n’a eu lieu sans élément explicite qui l’établit. Toute donnée absente reste signalée par le marqueur exact dans l’audit ou la checklist, et ne devient jamais une affirmation dans la section 4.`;

function isRateLimited(address) {
  const now = Date.now();
  const recent = (requestsByAddress.get(address) || []).filter(time => now - time < requestWindowMs);
  if (recent.length >= requestLimit) {
    requestsByAddress.set(address, recent);
    return true;
  }
  recent.push(now);
  requestsByAddress.set(address, recent);
  return false;
}

async function generateDossier(caseData) {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    const error = new Error('Clé Gemini absente. Ajoutez GOOGLE_API_KEY dans le fichier .env puis redémarrez le serveur.');
    error.status = 503;
    throw error;
  }

  const model = getModel();
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: aegisSystemInstruction }]
      },
      contents: [{ role: 'user', parts: [{ text: buildUserPrompt(caseData) }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 4096 }
    })
  });

  if (!response.ok) {
    console.error(`Gemini API returned HTTP ${response.status} for model ${model}`);
    const message = response.status === 404
      ? `Modèle Gemini « ${model} » introuvable ou indisponible. Vérifiez GEMINI_MODEL.`
      : response.status === 429
        ? 'Quota Gemini atteint. Vérifiez les limites et la facturation de votre projet Google AI Studio.'
        : [401, 403].includes(response.status)
          ? 'Google a refusé la clé Gemini. Vérifiez sa validité, ses restrictions et l’accès à l’API.'
          : `Gemini a refusé la requête (HTTP ${response.status}). Vérifiez le modèle et la configuration de l’API.`;
    const error = new Error(message);
    error.status = response.status === 429 ? 429 : 502;
    throw error;
  }

  const result = await response.json();
  const dossier = result.candidates?.[0]?.content?.parts
    ?.map(part => part.text || '')
    .join('\n')
    .trim();
  if (!dossier) {
    const error = new Error('Gemini n’a pas renvoyé de texte. Vérifiez les données du dossier et réessayez.');
    error.status = 502;
    throw error;
  }
  return dossier;
}

await loadLocalEnvironment();

const server = createServer(async (request, response) => {
  const host = request.headers.host?.toLowerCase();
  if (!host || !allowedHosts.has(host)) {
    sendJson(response, 403, { error: 'Hôte non autorisé.' });
    return;
  }

  const url = new URL(request.url, `http://${host}`);
  if (request.method === 'GET' && url.pathname === '/') {
    try {
      const html = await readFile(join(root, 'index.html'));
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer'
      });
      response.end(html);
    } catch {
      sendJson(response, 500, { error: 'Impossible de charger l’application.' });
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/health') {
    await loadLocalEnvironment();
    sendJson(response, 200, { ok: true, model: getModel(), geminiConfigured: Boolean(process.env.GOOGLE_API_KEY) });
    return;
  }

  if (request.method !== 'POST' || url.pathname !== '/api/generate') {
    sendJson(response, 404, { error: 'Route introuvable.' });
    return;
  }

  const origin = request.headers.origin;
  if (origin) {
    let originUrl;
    try {
      originUrl = new URL(origin);
    } catch {
      sendJson(response, 403, { error: 'Origine non autorisée.' });
      return;
    }
    if (!['http:', 'https:'].includes(originUrl.protocol) || originUrl.host.toLowerCase() !== host) {
      sendJson(response, 403, { error: 'Origine non autorisée.' });
      return;
    }
  }
  if (isRateLimited(request.socket.remoteAddress || 'local')) {
    sendJson(response, 429, { error: 'Trop de générations. Patientez avant de réessayer.' });
    return;
  }

  try {
    await loadLocalEnvironment();
    const caseData = normalizeCase(await readJsonBody(request));
    const dossier = await generateDossier(caseData);
    sendJson(response, 200, { dossier });
  } catch (error) {
    sendJson(response, error.status || 500, {
      error: error.status ? error.message : 'Erreur interne pendant la génération.'
    });
  }
});

server.listen(port, listenAddress, () => {
  console.log(`AEGIS-7 server listening on ${listenAddress}:${port}`);
  console.log(`Gemini model: ${getModel()}`);
});
