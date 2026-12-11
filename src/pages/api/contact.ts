// Contact-form endpoint. Runs as a Vercel serverless function.
// Receives POSTed form data, validates lightly, and sends an email
// notification to info@wilcofin.com and jgillett@wilcofin.com via Resend.
//
// The Astro prerender flag is set to false so this file is NOT included
// in the static build — it's deployed as a dynamic endpoint.
export const prerender = false;

import type { APIRoute } from 'astro';
import { Resend } from 'resend';
import { formatLeadSourceHtml, formatLeadSourceText, parseLeadSource } from '../../lib/lead-source';

// Where contact-form notifications go. Both addresses on purpose: info@ is
// the public inbox, jgillett@ is Jon's own mailbox, so a lead is not missed
// if info@ is a mailbox/alias that nobody is watching. Edit here to change.
const CONTACT_RECIPIENTS = ['info@wilcofin.com', 'jgillett@wilcofin.com'];

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * Returns a short reason string if the submission has strong spam
 * signals — false-positive-resistant heuristics tuned for the kind of
 * random-consonant-cluster bots that hit small contact forms. Returns
 * null for legitimate-looking submissions.
 */
function looksLikeSpam(args: { name: string; email: string; message: string; phone: string }): string | null {
  const m = args.message.toLowerCase();
  const lettersOnly = m.replace(/[^a-z]/g, '');

  // 1. Vowel ratio. Real English averages 35-45% vowels per letter.
  // Random consonant strings sit below 25%. Apply only on substantial
  // messages so a real one-liner ("ok?") doesn't trip it.
  if (lettersOnly.length >= 40) {
    const vowels = (lettersOnly.match(/[aeiouy]/g) || []).length;
    const vowelRatio = vowels / lettersOnly.length;
    if (vowelRatio < 0.22) return 'low-vowel-ratio';
  }

  // 2. Single tokens longer than 22 chars. Real English caps around
  // ~18 chars except for chemical compounds. Bots produce words like
  // "YyErjcwdkdjwjjwjjdwjddjwsjf".
  const tokens = m.split(/\s+/).filter(Boolean);
  if (tokens.some((t) => t.length > 22)) return 'over-long-token';

  // 3. Embedded mention of our own domain or firm name inside the
  // message body — a common bot tell where they paste the target
  // brand into the text field ("...please contact me — wilco
  // financial."). Legitimate prospects don't sign a first message
  // with the firm they're contacting.
  const brandRe = /\b(wilcofin(?:\.com)?|wilco\s+fin(?:ancial)?)\b/i;
  if (brandRe.test(args.message)) return 'self-brand-mention';

  // 3b. Short generic first-contact bodies (< 20 words, no specific
  // question or context). These are the bot template — "I would like
  // more information. Please contact me." — where the volume of
  // vagueness signals automation. We tolerate short messages fine
  // when they contain something specific (a name, a topic, a number),
  // but a 15-word body composed entirely of generic filler is spam.
  const wordCount = tokens.length;
  const genericPhrases = /\b(more information|please contact me|get in touch|reach out to me|interested in your services)\b/i;
  const genericHits = (args.message.match(new RegExp(genericPhrases, 'gi')) || []).length;
  if (wordCount < 20 && genericHits >= 2) return 'short-generic-body';

  // 4. Long run of repeating characters ("aaaaa", "wwwww") — gibberish
  // or keyboard mash.
  if (/(.)\1{4,}/.test(m)) return 'repeated-chars';

  // 5. Substantial message with zero spaces — bots that smash random
  // text without punctuation.
  if (args.message.length > 60 && !args.message.includes(' ')) return 'no-spaces';

  // 6. Name field that looks bot-generated. Real names: usually 2+
  // tokens, mostly letters. Bots: random strings like "GeraldTek".
  // We don't reject single-word names (people legitimately use them),
  // but we flag a name that has zero vowels.
  const nameLetters = args.name.replace(/[^a-zA-Z]/g, '').toLowerCase();
  if (nameLetters.length >= 6) {
    const nv = (nameLetters.match(/[aeiouy]/g) || []).length / nameLetters.length;
    if (nv < 0.15) return 'low-vowel-name';
  }

  return null;
}

export const POST: APIRoute = async ({ request }) => {
  // Resolve API key at call time (not at module load) so builds without
  // the secret still compile; only requests at runtime require it.
  // process.env is the reliable runtime reader on Vercel serverless —
  // import.meta.env in SSR mode can get replaced at build time.
  const apiKey = process.env.RESEND_API_KEY || import.meta.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('[contact] RESEND_API_KEY missing at runtime');
    return json({ ok: false, error: 'Email service is not configured.' }, 500);
  }

  // Accept both application/x-www-form-urlencoded (native <form> submit)
  // and multipart/form-data (browsers sometimes send this for richer forms).
  let name = '';
  let email = '';
  let phone = '';
  let message = '';
  let trap = ''; // simple spam check
  let leadSource = parseLeadSource(undefined);
  // Pension landing page (/pension) posts to this same endpoint with
  // form_source=pension, a combined "email or phone" field, an optional
  // note, and the hidden checkup_answers field.
  let formSource = '';
  let emailOrPhone = '';
  let note = '';
  let checkupAnswers = '';
  let pensionStep = ''; // 'checkup_followup' for the optional contact step after the checkup
  let followEmail = '';
  let followPhone = '';

  const contentType = request.headers.get('content-type') || '';
  try {
    if (contentType.includes('application/json')) {
      const body = await request.json();
      name = String(body.name ?? '');
      email = String(body.email ?? '');
      phone = String(body.phone ?? '');
      message = String(body.message ?? '');
      trap = String(body.website ?? '');
      leadSource = parseLeadSource(body);
      formSource = String(body.form_source ?? '');
      emailOrPhone = String(body.emailOrPhone ?? '');
      note = String(body.note ?? '');
      checkupAnswers = String(body.checkup_answers ?? '');
      pensionStep = String(body.source ?? '');
      followEmail = String(body.email ?? '');
      followPhone = String(body.phone ?? '');
    } else {
      const form = await request.formData();
      name = String(form.get('name') ?? '');
      email = String(form.get('email') ?? '');
      phone = String(form.get('phone') ?? '');
      message = String(form.get('message') ?? '');
      trap = String(form.get('website') ?? '');
      leadSource = parseLeadSource(form);
      formSource = String(form.get('form_source') ?? '');
      emailOrPhone = String(form.get('emailOrPhone') ?? '');
      note = String(form.get('note') ?? '');
      checkupAnswers = String(form.get('checkup_answers') ?? '');
      pensionStep = String(form.get('source') ?? '');
      followEmail = String(form.get('email') ?? '');
      followPhone = String(form.get('phone') ?? '');
    }
  } catch (err) {
    return json({ ok: false, error: 'Could not read submission.' }, 400);
  }

  // Honeypot — hidden field only bots tend to fill. Respond OK but drop.
  if (trap.trim() !== '') return json({ ok: true, spam: true });

  if (formSource.trim() === 'pension') {
    return handlePensionSubmission({
      apiKey, name, emailOrPhone, note, checkupAnswers, leadSource,
      followup: pensionStep.trim() === 'checkup_followup',
      followEmail, followPhone,
    });
  }

  // Minimal validation
  name = name.trim();
  email = email.trim();
  phone = phone.trim();
  message = message.trim();

  if (!name || name.length > 200) return json({ ok: false, error: 'Please provide your name.' }, 400);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200)
    return json({ ok: false, error: 'Please provide a valid email address.' }, 400);
  if (!message || message.length > 8000)
    return json({ ok: false, error: 'Please include a message.' }, 400);
  if (phone.length > 40) return json({ ok: false, error: 'Phone number is too long.' }, 400);

  // Heuristic spam filter — catches the random-consonant-cluster bots
  // that fill the form with gibberish to bypass simple validation.
  // Returns a "spam" signature label if any signal trips; logged server-
  // side so we can audit false positives. Response to the client is
  // still ok:true so the bot thinks it succeeded.
  const spamReason = looksLikeSpam({ name, email, message, phone });
  if (spamReason) {
    console.warn('[contact] dropped as spam:', spamReason, '| from:', email, '| msg snippet:', message.slice(0, 80));
    return json({ ok: true, spam: true });
  }

  const resend = new Resend(apiKey);

  const subject = `New contact form — ${name}`;
  const textBody = [
    `Name:    ${name}`,
    `Email:   ${email}`,
    phone ? `Phone:   ${phone}` : null,
    '',
    'Message:',
    message,
    '',
    formatLeadSourceText(leadSource),
    '',
    '---',
    'Sent from the contact form at https://www.wilcofin.com/contact',
  ]
    .filter((l) => l !== null)
    .join('\n');

  const htmlBody = `
    <div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1a2238;max-width:620px;">
      <h2 style="font-family:Georgia,serif;color:#011342;margin:0 0 16px;">New contact form submission</h2>
      <table style="border-collapse:collapse;width:100%;margin-bottom:20px;">
        <tr><td style="padding:6px 0;color:#5a6582;font-size:14px;width:90px;">Name</td><td style="padding:6px 0;font-weight:600;">${esc(name)}</td></tr>
        <tr><td style="padding:6px 0;color:#5a6582;font-size:14px;">Email</td><td style="padding:6px 0;"><a href="mailto:${esc(email)}" style="color:#011342;">${esc(email)}</a></td></tr>
        ${phone ? `<tr><td style="padding:6px 0;color:#5a6582;font-size:14px;">Phone</td><td style="padding:6px 0;"><a href="tel:${esc(phone)}" style="color:#011342;">${esc(phone)}</a></td></tr>` : ''}
      </table>
      <div style="border-left:3px solid #81c460;padding:4px 14px;background:#f7f9fc;white-space:pre-wrap;line-height:1.55;">${esc(message)}</div>
      ${formatLeadSourceHtml(leadSource)}
      <p style="color:#5a6582;font-size:12px;margin-top:24px;">Sent from the contact form at <a href="https://www.wilcofin.com/contact" style="color:#011342;">wilcofin.com/contact</a>.</p>
    </div>
  `;

  try {
    const result = await resend.emails.send({
      // Using the verified wilcofin.com domain, with a functional-looking
      // inbox-side address. Reply-to is set to the prospect's email so
      // hitting Reply goes straight to them.
      from: 'Wilco Contact Form <contact@wilcofin.com>',
      to: CONTACT_RECIPIENTS,
      replyTo: email,
      subject,
      text: textBody,
      html: htmlBody,
    });
    if ((result as any).error) {
      console.error('[contact] Resend error', (result as any).error);
      return json({ ok: false, error: 'Message could not be delivered. Please try again.' }, 502);
    }
    return json({ ok: true });
  } catch (err) {
    console.error('[contact] Unexpected failure', err);
    return json({ ok: false, error: 'Message could not be delivered. Please try again.' }, 502);
  }
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Strip control characters (keeping newlines and tabs) and cap length.
const cleanText = (s: string, max: number) =>
  s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/g, '').trim().slice(0, max);

/**
 * Pension landing page submission. Same provider (Resend), env var
 * (RESEND_API_KEY), sender and recipient (info@) as the contact form.
 * The visitor gives either an email or a phone number.
 */
async function handlePensionSubmission(args: {
  apiKey: string;
  name: string;
  emailOrPhone: string;
  note: string;
  checkupAnswers: string;
  leadSource: ReturnType<typeof parseLeadSource>;
  followup?: boolean;
  followEmail?: string;
  followPhone?: string;
}): Promise<Response> {
  const name = args.name.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
  const ep = args.emailOrPhone.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
  const note = cleanText(args.note, 4000);
  // Compliance: the review form no longer carries checkup answers. Only the
  // checkup follow-up step may send them; anything else is dropped.
  const checkup = args.followup === true ? cleanText(args.checkupAnswers, 6000) : '';

  const followup = args.followup === true;
  let email = '';
  let phone = '';

  if (followup) {
    // Optional contact step after the checkup: name, email and phone are all
    // optional, but an email or a phone is required (the page sends nothing when
    // both are blank).
    if (name.length > 200) return json({ ok: false, error: 'Name is too long.' }, 400);
    email = (args.followEmail ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
    phone = (args.followPhone ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
    if (email && (!EMAIL_RE.test(email) || email.length > 200))
      return json({ ok: false, error: 'Please check the email you entered.' }, 400);
    if (phone && (phone.length > 40 || /[a-z@]/i.test(phone) || phone.replace(/\D/g, '').length < 7))
      return json({ ok: false, error: 'Please check the phone number you entered.' }, 400);
    // Compliance: a follow-up needs an email or a phone; a name alone is not enough.
    if (!email && !phone)
      return json({ ok: false, error: 'Please provide an email or phone number.' }, 400);
  } else {
    if (!name || name.length > 200) return json({ ok: false, error: 'Please provide your name.' }, 400);
    if (!ep || ep.length > 200)
      return json({ ok: false, error: 'Please provide a valid email or phone number.' }, 400);

    const isEmail = EMAIL_RE.test(ep);
    const isPhone = !/[a-z@]/i.test(ep) && ep.replace(/\D/g, '').length >= 7;
    if (!isEmail && !isPhone)
      return json({ ok: false, error: 'Please provide a valid email or phone number.' }, 400);

    email = isEmail ? ep : '';
    phone = isEmail ? '' : ep;
  }

  // Same heuristic spam filter as the contact form, applied to the note.
  const spamReason = looksLikeSpam({ name, email, message: note, phone });
  if (spamReason) {
    console.warn('[contact:pension] dropped as spam:', spamReason, '| msg snippet:', note.slice(0, 80));
    return json({ ok: true, spam: true });
  }

  const checkupText = checkup || 'Checkup not completed';
  const noteText = note || '(none)';

  const subject = followup
    ? `New pension checkup follow-up — ${name || email || phone}`
    : `New pension page request — ${name}`;
  const sourceValue = followup ? 'checkup_followup' : 'review_form';
  const formLabel = followup
    ? 'Pension landing page (/pension), checkup follow-up step'
    : 'Pension landing page (/pension), review form';
  const heading = followup ? 'New pension checkup follow-up' : 'New pension page request';
  const nameText = name || '(not provided)';
  const textBody = [
    `Form:    ${formLabel}`,
    `Source:  ${sourceValue}`,
    `Name:    ${nameText}`,
    email ? `Email:   ${email}` : null,
    phone ? `Phone:   ${phone}` : null,
    ...(followup ? [] : ['', 'Questions / note:', noteText]),
    '',
    'Checkup answers:',
    checkupText,
    '',
    formatLeadSourceText(args.leadSource),
    '',
    '---',
    'Sent from the pension landing page at https://www.wilcofin.com/pension',
  ]
    .filter((l) => l !== null)
    .join('\n');

  const htmlBody = `
    <div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1a2238;max-width:620px;">
      <h2 style="font-family:Georgia,serif;color:#011342;margin:0 0 4px;">${heading}</h2>
      <p style="margin:0 0 16px;color:#5a6582;font-size:14px;">Form: ${esc(formLabel)}</p>
      <p style="margin:0 0 16px;color:#5a6582;font-size:14px;">Source: ${esc(sourceValue)}</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:20px;">
        <tr><td style="padding:6px 0;color:#5a6582;font-size:14px;width:90px;">Name</td><td style="padding:6px 0;font-weight:600;">${esc(nameText)}</td></tr>
        ${email ? `<tr><td style="padding:6px 0;color:#5a6582;font-size:14px;">Email</td><td style="padding:6px 0;"><a href="mailto:${esc(email)}" style="color:#011342;">${esc(email)}</a></td></tr>` : ''}
        ${phone ? `<tr><td style="padding:6px 0;color:#5a6582;font-size:14px;">Phone</td><td style="padding:6px 0;"><a href="tel:${esc(phone)}" style="color:#011342;">${esc(phone)}</a></td></tr>` : ''}
      </table>
      ${followup ? '' : `<p style="margin:0 0 6px;color:#5a6582;font-size:14px;">Questions / note</p>
      <div style="border-left:3px solid #c9a96a;padding:4px 14px;background:#f7f9fc;white-space:pre-wrap;line-height:1.55;">${esc(noteText)}</div>`}
      <p style="margin:16px 0 6px;color:#5a6582;font-size:14px;">Checkup answers</p>
      <div style="border-left:3px solid #c9a96a;padding:4px 14px;background:#f7f9fc;white-space:pre-wrap;line-height:1.55;">${esc(checkupText)}</div>
      ${formatLeadSourceHtml(args.leadSource)}
      <p style="color:#5a6582;font-size:12px;margin-top:24px;">Sent from the pension landing page at <a href="https://www.wilcofin.com/pension" style="color:#011342;">wilcofin.com/pension</a>.</p>
    </div>
  `;

  try {
    const resend = new Resend(args.apiKey);
    const result = await resend.emails.send({
      from: 'Wilco Contact Form <contact@wilcofin.com>',
      to: ['info@wilcofin.com'],
      ...(email ? { replyTo: email } : {}),
      subject,
      text: textBody,
      html: htmlBody,
    });
    if ((result as any).error) {
      console.error('[contact:pension] Resend error', (result as any).error);
      return json({ ok: false, error: 'Your request could not be delivered. Please try again.' }, 502);
    }
    return json({ ok: true });
  } catch (err) {
    console.error('[contact:pension] Unexpected failure', err);
    return json({ ok: false, error: 'Your request could not be delivered. Please try again.' }, 502);
  }
}

