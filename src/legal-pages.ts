import type { FastifyInstance } from 'fastify';

/**
 * Public pages the app stores ask for: privacy policy, terms of use, player
 * support and how to delete an account. Who runs the game and how to reach
 * them come from the environment, so the pages carry no personal details in
 * the code.
 */
export type LegalConfig = {
  /** Who runs the game, as players should see it. */
  operator: string;
  /** Where players write for support, privacy questions and deletion requests. */
  contactEmail?: string;
  /** When the privacy policy and terms last changed, as an ISO date. */
  updated: string;
};

export function readLegalConfig(env: NodeJS.ProcessEnv): LegalConfig {
  const email = env.LEGAL_CONTACT_EMAIL?.trim();
  return {
    operator: env.LEGAL_OPERATOR_NAME?.trim() || 'the FarmLand team',
    contactEmail: email && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email) ? email : undefined,
    updated: /^\d{4}-\d{2}-\d{2}$/.test(env.LEGAL_UPDATED ?? '') ? env.LEGAL_UPDATED! : '2026-12-24',
  };
}

const escape = (text: string) => text.replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

const pages = ['privacy', 'terms', 'support', 'delete-account'] as const;
type Page = typeof pages[number];
const titles: Record<Page, string> = {
  privacy: 'Privacy policy', terms: 'Terms of use', support: 'Player support', 'delete-account': 'Delete your account',
};

function layout(page: Page, config: LegalConfig, body: string) {
  const nav = pages.map((other) => other === page ? `<strong>${titles[other]}</strong>` : `<a href="${other}">${titles[other]}</a>`).join(' · ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${titles[page]} · FarmLand</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; background: #f6efd9; color: #22301f; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  header { background: #193f32; color: #fff5dc; padding: 20px 24px; border-bottom: 4px solid #eab748; }
  header h1 { margin: 0; font-size: 26px; }
  header p { margin: 4px 0 0; color: #d8e8d0; font-size: 14px; }
  main { max-width: 760px; margin: 0 auto; padding: 8px 24px 48px; }
  nav { margin: 16px 0 8px; font-size: 14px; }
  a { color: #1d5a3a; }
  h2 { color: #193f32; font-size: 20px; margin-top: 28px; }
  li { margin: 4px 0; }
  .note { background: #fff5dc; border-left: 4px solid #eab748; padding: 10px 14px; border-radius: 6px; }
</style>
</head>
<body>
<header><h1>${titles[page]}</h1><p>FarmLand · run by ${escape(config.operator)}</p></header>
<main>
<nav>${nav}</nav>
${body}
</main>
</body>
</html>
`;
}

function contact(config: LegalConfig) {
  return config.contactEmail
    ? `email <a href="mailto:${escape(config.contactEmail)}">${escape(config.contactEmail)}</a>`
    : 'use the contact details on the game\'s store page';
}

function privacy(config: LegalConfig) {
  return `<p>Last updated ${config.updated}.</p>
<p>This policy explains what FarmLand, a farming game, collects when you play, why, and the choices you have. FarmLand is run by ${escape(config.operator)}.</p>

<h2>What we collect</h2>
<ul>
  <li><strong>Your account.</strong> When you sign in with Google or with an email address and password, Google Firebase Authentication gives us an account ID and your email address. We use them to keep your farm yours and to verify your email address. We never see your Google password.</li>
  <li><strong>Your farm.</strong> The farm name you choose, your farm's progress (crops, animals, buildings, coins, orders, levels and rewards) and the place on the map you pick for your farm. We do not use your device's location: the map place is the one you choose.</li>
  <li><strong>What other players see.</strong> Your farm name, farm ID, avatar and ranking appear on leaderboards and to players near your farm.</li>
  <li><strong>Ads.</strong> The game shows a banner ad while you play, an occasional full-screen ad after a result such as a level up, and rewarded ads that you choose to watch for in-game rewards. Ads are served by Google AdMob. Google may collect device identifiers, such as the advertising ID, and information about the ad. Where the law requires it, Google's consent form asks before personalised ads are shown, and you can change your answer at any time under More › Rewards › Ad privacy options. We record that you finished an ad so we can give you its reward. See <a href="https://policies.google.com/technologies/partner-sites">how Google uses information from apps that use its services</a>.</li>
  <li><strong>Optional usage counts and diagnostics.</strong> Only if you turn them on in Settings, the game sends a farm-open event with your platform, and crash or performance reports. They are off until you turn them on, and you can turn them off at any time.</li>
  <li><strong>Server logs.</strong> Our server keeps short technical logs of requests (the route, result and time taken) to keep the game running and secure. Our hosting provider may log IP addresses.</li>
</ul>

<h2>How we use it</h2>
<p>We use this information to run the game and save your progress, show leaderboards, give ad rewards, answer support requests, fix problems and prevent cheating and abuse. We do not sell your personal information.</p>

<h2>Who we share it with</h2>
<p>Google (Firebase Authentication and AdMob) and our hosting provider process information for us to run the game. We share information only with them, with other players as described above, or when the law requires it.</p>

<h2>How long we keep it</h2>
<p>We keep your account and farm while your account exists. When you delete your account, we delete your farm, map, profile, rankings and sign-in account. Copies in routine server backups expire on the backup schedule. See <a href="delete-account">how to delete your account</a>.</p>

<h2>Your choices and rights</h2>
<p>You can change ad consent and optional usage counts and diagnostics in the game, and delete your account at any time. Depending on where you live, you may have the right to access, correct, delete or move your information, or to object to how it is used. To ask, ${contact(config)}.</p>

<h2>Children</h2>
<p>FarmLand is not directed at children under 13, and we do not knowingly collect personal information from them. If you believe a child has given us information, ${contact(config)} and we will delete it.</p>

<h2>Security</h2>
<p>Information travels over encrypted connections, and access to our servers is restricted. No system is perfectly secure, but we work to protect your information.</p>

<h2>Changes</h2>
<p>If we change this policy, we will update the date above and, for important changes, tell you in the game.</p>

<h2>Contact</h2>
<p>For questions about this policy, ${contact(config)}.</p>`;
}

function terms(config: LegalConfig) {
  return `<p>Last updated ${config.updated}.</p>
<p>These terms apply when you play FarmLand, run by ${escape(config.operator)}. By playing, you agree to them.</p>

<h2>Your account</h2>
<p>Keep your sign-in details safe; you are responsible for what happens on your account. Choose a farm name that is not offensive, misleading or someone else's trademark. We may rename farms that break this rule.</p>

<h2>Coins and items</h2>
<p>Coins, crops, animals and other items in the game are virtual. They have no cash value, cannot be exchanged for money and are not your property. We may change how the game's economy works to keep it fair and fun.</p>

<h2>Fair play</h2>
<p>Do not cheat, use bots or modified apps, exploit bugs, attack our servers or harass other players. We may reset progress, remove rankings or suspend accounts that do.</p>

<h2>Ads</h2>
<p>Rewarded ads are optional. Rewards are given once the ad network confirms the ad was watched.</p>

<h2>The service</h2>
<p>We work to keep FarmLand running, but it is provided as it is, without guarantees that it will always be available or free of errors. We may change, pause or end the game or any feature. To the extent the law allows, we are not liable for lost progress or indirect losses. Nothing in these terms limits rights you have under the law where you live.</p>

<h2>Ending</h2>
<p>You can stop playing and <a href="delete-account">delete your account</a> at any time. We may end accounts that break these terms.</p>

<h2>Changes</h2>
<p>We may update these terms. We will update the date above, and continuing to play means you accept the new terms.</p>

<h2>Contact</h2>
<p>For questions about these terms, ${contact(config)}.</p>`;
}

function support(config: LegalConfig) {
  return `<p>Need help with FarmLand? ${config.contactEmail ? `Email <a href="mailto:${escape(config.contactEmail)}">${escape(config.contactEmail)}</a>` : 'Use the contact details on the game\'s store page'}. Tell us your farm name and what happened, and we will get back to you.</p>
<h2>Common questions</h2>
<ul>
  <li><strong>My progress is missing.</strong> Make sure you sign in with the same Google account or email address you used before. Your farm is saved on our server, not on your device.</li>
  <li><strong>I did not get an ad reward.</strong> Rewards arrive once the ad network confirms the ad. Wait a minute, then reopen the game.</li>
  <li><strong>How do I change ad consent?</strong> Open More › Rewards › Ad privacy options.</li>
  <li><strong>How do I turn off music or sounds?</strong> Open More › Settings.</li>
  <li><strong>How do I delete my account?</strong> See <a href="delete-account">Delete your account</a>.</li>
</ul>
<p>Read our <a href="privacy">privacy policy</a> and <a href="terms">terms of use</a>.</p>`;
}

function deleteAccount(config: LegalConfig) {
  return `<p>You can delete your FarmLand account, run by ${escape(config.operator)}, and its data at any time.</p>
<h2>In the game</h2>
<ol>
  <li>Open FarmLand and sign in.</li>
  <li>Tap <strong>More</strong>, then <strong>Settings</strong>.</li>
  <li>Tap <strong>Delete account</strong> and confirm.</li>
</ol>
<h2>Without the game</h2>
<p>If you can no longer open the game, ${contact(config)} from the email address you signed in with and ask us to delete your account. We will confirm once it is done.</p>
<h2>What is deleted</h2>
<ul>
  <li>Your sign-in account.</li>
  <li>Your farm and all its progress: crops, animals, buildings, coins, orders and rewards.</li>
  <li>Your map and farm location, farm name, avatar, profile and rankings.</li>
</ul>
<p class="note">Deleting is permanent and cannot be undone. Copies in routine server backups expire on the backup schedule. Records of ad rewards that ad networks keep are covered by their own policies.</p>`;
}

export function legalPage(page: string, config: LegalConfig): string | undefined {
  switch (page) {
    case 'privacy': return layout(page, config, privacy(config));
    case 'terms': return layout(page, config, terms(config));
    case 'support': return layout(page, config, support(config));
    case 'delete-account': return layout(page, config, deleteAccount(config));
    default: return undefined;
  }
}

/** Serves the pages at /legal/privacy, /legal/terms, /legal/support and /legal/delete-account. */
export function registerLegalPages(app: FastifyInstance, config: LegalConfig) {
  app.get<{ Params: { page: string } }>('/legal/:page', async (request, reply) => {
    const html = legalPage(request.params.page, config);
    if (!html) return reply.code(404).send();
    return reply
      .header('Cache-Control', 'public, max-age=3600')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
      .header('X-Content-Type-Options', 'nosniff')
      .type('text/html; charset=utf-8')
      .send(html);
  });
}
