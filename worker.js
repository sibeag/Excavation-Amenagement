const RESEND_API_URL = "https://api.resend.com/emails";
const MAX_REQUEST_BYTES = 20_000;

const VILLES = {
  bromont: "Bromont",
  granby: "Granby",
  sutton: "Sutton",
  knowlton: "Knowlton",
  "lac-brome": "Lac Brome",
  shefford: "Shefford",
  cowansville: "Cowansville",
  bolton: "Bolton",
  magog: "Magog",
  austin: "Austin",
  autre: "Autre ville de la région",
};

const SERVICES = {
  excavation: "Excavation / Terrassement",
  drain: "Drain français / Drainage",
  paysager: "Aménagement paysager",
  tourbe: "Pose de tourbe / Engazonnement",
  "pave-uni": "Pavé uni",
  dalles: "Dalles de béton / Béton estampé",
  murets: "Murets de béton / Mur de soutènement",
  enrochement: "Enrochement",
  transport: "Transport (équipement, pièces, vrac)",
  multiple: "Plusieurs services",
  autre: "Autre",
};

const ECHEANCES = {
  urgent: "Le plus tôt possible",
  "1mois": "Dans le prochain mois",
  printemps: "Au printemps",
  ete: "Cet été",
  automne: "À l'automne",
  flexible: "Date flexible",
};

const POSTES = {
  operateur: "Opérateur de machinerie",
  journalier: "Journalier / manœuvre",
  chauffeur: "Chauffeur classe 1 ou 3",
  autre: "Autre",
};

const PERMIS = {
  "classe-5": "Classe 5",
  "classe-3": "Classe 3",
  "classe-1": "Classe 1",
  aucun: "Aucun permis",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/soumission") {
      return handleSoumissionRequest(request, env);
    }

    return env.ASSETS.fetch(request);
  },
};

export async function handleSoumissionRequest(request, env) {
  const entetesCors = creerEntetesCors(request, env);

  if (!entetesCors) {
    return jsonResponse({ ok: false, error: "Origine non permise." }, 403);
  }

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...entetesCors,
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "Méthode non permise." },
      405,
      { ...entetesCors, Allow: "POST, OPTIONS" },
    );
  }

  return handleSoumission(request, env, entetesCors);
}

async function handleSoumission(request, env, entetesCors) {
  const repondre = (body, status = 200, headers = {}) =>
    jsonResponse(body, status, { ...entetesCors, ...headers });

  const tailleDeclaree = Number(request.headers.get("Content-Length") || 0);
  if (tailleDeclaree > MAX_REQUEST_BYTES) {
    return repondre({ ok: false, error: "La demande est trop volumineuse." }, 413);
  }

  if (!request.headers.get("Content-Type")?.includes("application/json")) {
    return repondre({ ok: false, error: "Format de requête invalide." }, 415);
  }

  let donnees;
  try {
    donnees = await request.json();
  } catch {
    return repondre({ ok: false, error: "Requête invalide." }, 400);
  }

  if (!donnees || typeof donnees !== "object" || Array.isArray(donnees)) {
    return repondre({ ok: false, error: "Requête invalide." }, 400);
  }

  if (JSON.stringify(donnees).length > MAX_REQUEST_BYTES) {
    return repondre({ ok: false, error: "La demande est trop volumineuse." }, 413);
  }

  const soumission = {
    prenom: nettoyer(donnees.prenom, 80),
    nom: nettoyer(donnees.nom, 80),
    telephone: nettoyer(donnees.telephone, 30),
    courriel: nettoyer(donnees.courriel, 254).toLowerCase(),
    ville: nettoyer(donnees.ville, 40),
    adresse: nettoyer(donnees.adresse, 180),
    service: nettoyer(donnees.service, 40),
    echeance: nettoyer(donnees.echeance, 40),
    description: nettoyerDescription(donnees.description, 3_000),
    siteweb: nettoyer(donnees.siteweb, 180),
    submissionId: nettoyer(donnees.submissionId, 36),
  };

  // Les robots remplissent souvent ce champ invisible. On répond normalement,
  // mais aucun courriel ni événement de conversion ne sera produit.
  if (soumission.siteweb) {
    return repondre({ ok: true, accepted: false });
  }

  // Les candidatures de la page Carrière passent par la même route.
  if (nettoyer(donnees.type, 20) === "carriere") {
    return envoyerCandidature(donnees, env, repondre);
  }

  const erreur = validerSoumission(soumission);
  if (erreur) {
    return repondre({ ok: false, error: erreur }, 400);
  }

  const destinataires = extraireDestinataires(env.RESEND_TO_EMAIL);
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL || destinataires.length === 0) {
    return repondre(
      {
        ok: false,
        error: "Le service de courriel est temporairement indisponible.",
      },
      503,
    );
  }

  const ville = VILLES[soumission.ville] || "Non précisée";
  const nomComplet =
    [soumission.prenom, soumission.nom].filter(Boolean).join(" ") || "Nom non précisé";
  const service = SERVICES[soumission.service] || "Non précisé";
  const echeance = ECHEANCES[soumission.echeance] || "Non précisée";

  const courriel = {
    from: env.RESEND_FROM_EMAIL,
    to: destinataires,
    ...(soumission.courriel ? { reply_to: soumission.courriel } : {}),
    subject: `Nouvelle soumission — ${nomComplet} (${soumission.telephone})`,
    text: creerVersionTexte(soumission, { nomComplet, ville, service, echeance }),
    html: creerVersionHtml(soumission, { nomComplet, ville, service, echeance }),
  };

  let reponseResend;
  try {
    reponseResend = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `soumission-${soumission.submissionId}`,
      },
      body: JSON.stringify(courriel),
    });
  } catch {
    return repondre(
      { ok: false, error: "Impossible d'envoyer la demande pour le moment." },
      502,
    );
  }

  if (!reponseResend.ok) {
    return repondre(
      { ok: false, error: "Impossible d'envoyer la demande pour le moment." },
      502,
    );
  }

  return repondre({
    ok: true,
    accepted: true,
    submissionId: soumission.submissionId,
    conversionTarget: cibleConversionValide(env.GOOGLE_ADS_CONVERSION_TARGET)
      ? env.GOOGLE_ADS_CONVERSION_TARGET
      : null,
  });
}

async function envoyerCandidature(donnees, env, repondre) {
  const candidature = {
    prenom: nettoyer(donnees.prenom, 80),
    nom: nettoyer(donnees.nom, 80),
    telephone: nettoyer(donnees.telephone, 30),
    courriel: nettoyer(donnees.courriel, 254).toLowerCase(),
    ville: nettoyer(donnees.ville, 80),
    poste: nettoyer(donnees.poste, 40),
    permis: nettoyer(donnees.permis, 40),
    experience: nettoyerDescription(donnees.experience, 3_000),
    submissionId: nettoyer(donnees.submissionId, 36),
  };

  const erreur = validerCandidature(candidature);
  if (erreur) {
    return repondre({ ok: false, error: erreur }, 400);
  }

  const destinataires = extraireDestinataires(env.RESEND_TO_EMAIL);
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL || destinataires.length === 0) {
    return repondre(
      { ok: false, error: "Le service de courriel est temporairement indisponible." },
      503,
    );
  }

  const nomComplet =
    [candidature.prenom, candidature.nom].filter(Boolean).join(" ") || "Nom non précisé";
  const poste = POSTES[candidature.poste] || "Non précisé";
  const lignes = [
    ["Nom", nomComplet],
    ["Téléphone", candidature.telephone],
    ["Courriel", candidature.courriel || "Non précisé"],
    ["Ville", candidature.ville || "Non précisée"],
    ["Poste visé", poste],
    ["Permis de conduire", PERMIS[candidature.permis] || "Non précisé"],
  ];

  const texte = [
    "Nouvelle candidature — page Carrière",
    "",
    ...lignes.map(([titre, valeur]) => `${titre} : ${valeur}`),
    "",
    "Expérience :",
    candidature.experience || "Non précisée",
    "",
    `Référence : ${candidature.submissionId}`,
  ].join("\n");

  const html = `<!doctype html>
<html lang="fr">
  <body style="margin:0;padding:24px 16px;background:#f8fafc;font-family:Arial,sans-serif;color:#334155;">
    <div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:28px;">
      <h1 style="margin:0 0 20px;color:#1e3a2f;font-size:22px;">Nouvelle candidature</h1>
      <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:24px;">${lignes
        .map(
          ([titre, valeur]) => `
        <tr>
          <td style="padding:10px 14px;color:#64748b;font-size:13px;border-bottom:1px solid #e2e8f0;">${echapperHtml(titre)}</td>
          <td style="padding:10px 14px;color:#0f1f1a;font-size:15px;font-weight:600;border-bottom:1px solid #e2e8f0;">${echapperHtml(valeur)}</td>
        </tr>`,
        )
        .join("")}</table>
      <h2 style="margin:0 0 8px;color:#1e3a2f;font-size:17px;">Expérience</h2>
      <p style="margin:0;padding:16px;background:#f8fafc;border-left:3px solid #9a4a1c;white-space:pre-wrap;line-height:1.6;">${echapperHtml(candidature.experience || "Non précisée")}</p>
      <p style="margin:24px 0 0;color:#94a3b8;font-size:12px;">Référence : ${echapperHtml(candidature.submissionId)}</p>
    </div>
  </body>
</html>`;

  let reponseResend;
  try {
    reponseResend = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `candidature-${candidature.submissionId}`,
      },
      body: JSON.stringify({
        from: env.RESEND_FROM_EMAIL,
        to: destinataires,
        ...(candidature.courriel ? { reply_to: candidature.courriel } : {}),
        subject: `Candidature — ${nomComplet} (${poste})`,
        text: texte,
        html,
      }),
    });
  } catch {
    return repondre(
      { ok: false, error: "Impossible d'envoyer la candidature pour le moment." },
      502,
    );
  }

  if (!reponseResend.ok) {
    return repondre(
      { ok: false, error: "Impossible d'envoyer la candidature pour le moment." },
      502,
    );
  }

  // Une candidature n'est pas un client : aucune conversion Google Ads.
  return repondre({
    ok: true,
    accepted: true,
    submissionId: candidature.submissionId,
    conversionTarget: null,
  });
}

function validerCandidature(candidature) {
  if (!candidature.telephone) {
    return "Veuillez indiquer votre numéro de téléphone.";
  }

  if (candidature.telephone.replace(/\D/g, "").length < 10) {
    return "Le numéro de téléphone est invalide.";
  }

  if (
    candidature.courriel &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidature.courriel)
  ) {
    return "L'adresse courriel est invalide.";
  }

  if (candidature.poste && !POSTES[candidature.poste]) {
    return "Le poste sélectionné est invalide.";
  }

  if (candidature.permis && !PERMIS[candidature.permis]) {
    return "Le permis sélectionné est invalide.";
  }

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      candidature.submissionId,
    )
  ) {
    return "Identifiant de demande invalide.";
  }

  return null;
}

function extraireDestinataires(valeur) {
  return [
    ...new Set(
      String(valeur || "")
        .split(",")
        .map((courriel) => courriel.trim())
        .filter(Boolean),
    ),
  ];
}

function creerEntetesCors(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return null;

  const urlRequete = new URL(request.url);
  const originesPermises = new Set([urlRequete.origin]);
  for (const origine of (env.FORM_ALLOWED_ORIGINS || "").split(",")) {
    if (origine.trim()) originesPermises.add(origine.trim());
  }

  if (
    !originesPermises.has(origin) &&
    !estOrigineLocalePermise(urlRequete, origin)
  ) {
    return null;
  }

  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
  };
}

function estOrigineLocalePermise(urlRequete, origin) {
  try {
    const urlOrigine = new URL(origin);
    return (
      estHoteLocal(urlRequete.hostname) &&
      estHoteLocal(urlOrigine.hostname) &&
      ["http:", "https:"].includes(urlOrigine.protocol)
    );
  } catch {
    return false;
  }
}

function estHoteLocal(hote) {
  return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hote);
}

function validerSoumission(soumission) {
  // Seul le téléphone est obligatoire; les autres champs sont facultatifs.
  if (!soumission.telephone) {
    return "Veuillez indiquer votre numéro de téléphone.";
  }

  if (
    soumission.courriel &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(soumission.courriel)
  ) {
    return "L'adresse courriel est invalide.";
  }

  if (soumission.telephone.replace(/\D/g, "").length < 10) {
    return "Le numéro de téléphone est invalide.";
  }

  if (soumission.ville && !VILLES[soumission.ville]) {
    return "La ville sélectionnée est invalide.";
  }

  if (soumission.service && !SERVICES[soumission.service]) {
    return "Le service sélectionné est invalide.";
  }

  if (soumission.echeance && !ECHEANCES[soumission.echeance]) {
    return "L'échéance sélectionnée est invalide.";
  }

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      soumission.submissionId,
    )
  ) {
    return "Identifiant de demande invalide.";
  }

  return null;
}

function nettoyer(valeur, longueurMax) {
  if (typeof valeur !== "string") return "";
  return valeur
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, longueurMax);
}

function nettoyerDescription(valeur, longueurMax) {
  if (typeof valeur !== "string") return "";
  return valeur
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, longueurMax);
}

function creerVersionTexte(soumission, libelles) {
  return [
    "Nouvelle demande de soumission — Espace SB",
    "",
    `Nom : ${libelles.nomComplet}`,
    `Téléphone : ${soumission.telephone}`,
    `Courriel : ${soumission.courriel || "Non précisé"}`,
    `Ville : ${libelles.ville}`,
    `Adresse des travaux : ${soumission.adresse || "Non précisée"}`,
    `Service : ${libelles.service}`,
    `Échéance souhaitée : ${libelles.echeance}`,
    "",
    "Description du projet :",
    soumission.description || "Non précisée",
    "",
    `Référence : ${soumission.submissionId}`,
  ].join("\n");
}

function creerVersionHtml(soumission, libelles) {
  const lignes = [
    ["Nom", libelles.nomComplet],
    ["Téléphone", soumission.telephone],
    ["Courriel", soumission.courriel || "Non précisé"],
    ["Ville", libelles.ville],
    ["Adresse des travaux", soumission.adresse || "Non précisée"],
    ["Service", libelles.service],
    ["Échéance souhaitée", libelles.echeance],
  ]
    .map(
      ([titre, valeur]) => `
        <tr>
          <td style="padding:10px 14px;color:#64748b;font-size:13px;border-bottom:1px solid #e2e8f0;">${echapperHtml(titre)}</td>
          <td style="padding:10px 14px;color:#0f1f1a;font-size:15px;font-weight:600;border-bottom:1px solid #e2e8f0;">${echapperHtml(valeur)}</td>
        </tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="fr">
  <body style="margin:0;padding:0;background:#f8fafc;font-family:Arial,sans-serif;color:#334155;">
    <div style="max-width:640px;margin:0 auto;padding:32px 16px;">
      <div style="background:#1e3a2f;padding:24px 28px;border-radius:10px 10px 0 0;">
        <p style="margin:0 0 6px;color:#d9c39f;font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;">Espace SB</p>
        <h1 style="margin:0;color:#ffffff;font-size:24px;line-height:1.3;">Nouvelle demande de soumission</h1>
      </div>
      <div style="background:#ffffff;border:1px solid #e2e8f0;border-top:0;padding:28px;border-radius:0 0 10px 10px;">
        <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:24px;">${lignes}</table>
        <h2 style="margin:0 0 8px;color:#1e3a2f;font-size:17px;">Description du projet</h2>
        <p style="margin:0;padding:16px;background:#f8fafc;border-left:3px solid #b8843a;white-space:pre-wrap;line-height:1.6;">${echapperHtml(soumission.description || "Non précisée")}</p>
        <p style="margin:24px 0 0;color:#94a3b8;font-size:12px;">Référence : ${echapperHtml(soumission.submissionId)}</p>
      </div>
    </div>
  </body>
</html>`;
}

function echapperHtml(valeur) {
  return String(valeur)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function cibleConversionValide(cible) {
  return /^AW-\d+\/[A-Za-z0-9_-]+$/.test(cible || "");
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}
