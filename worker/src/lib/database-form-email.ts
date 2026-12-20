import { canSendFormEmailCopy, claimFormEmailCopies, removeFormEmailCopy, type FormEmailCopy } from '../db/database-form-email';
import type { Bindings } from '../types';
import type { DbFormResponseQuestion, DbFormResponseSchema, DbValue } from './database-types';
import { databasePlaceText } from './database-place';

function formEmailTransport(env: Bindings) {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.FORM_EMAIL_FROM?.trim();
  return apiKey && from ? { apiKey, from } : null;
}

export function formEmailAvailable(env: Bindings) {
  return formEmailTransport(env) !== null;
}

function formatAnswer(question: DbFormResponseQuestion, value: DbValue) {
  if (question.type === 'place') return databasePlaceText(value);
  const option = (id: string) => question.options?.find((entry) => entry.id === id)?.name ?? id;
  if (Array.isArray(value)) return value.map((id) => option(String(id ?? ''))).join(', ');
  return typeof value === 'string' ? option(value) : String(value);
}

export function formEmailCopy(rowId: string, form: DbFormResponseSchema, cells: Record<string, DbValue>): FormEmailCopy {
  const subject = `Quilt · ${form.title.replace(/[\r\n]/g, ' ').trim()}`.slice(0, 300);
  const body = form.questions.flatMap((question) => {
    const value = cells[question.propertyId];
    if (value == null || value === '' || (Array.isArray(value) && !value.length)) return [];
    return [`${question.label}\n${formatAnswer(question, value)}`];
  }).join('\n\n');
  return { rowId, subject, body: body ? `${form.title}\n\n${body}` : form.title };
}

export async function sendPendingFormEmails(env: Bindings, now: number, send: (url: string, options: RequestInit) => Promise<Response> = fetch) {
  const transport = formEmailTransport(env);
  if (!transport) return;
  // Resend retains idempotency keys for 24 hours.
  const jobs = await claimFormEmailCopies(env.DB, now, now - 23 * 60 * 60 * 1000);
  for (const job of jobs) {
    if (!await canSendFormEmailCopy(env.DB, job.id)) {
      await removeFormEmailCopy(env.DB, job.id);
      continue;
    }
    let response: Response;
    try {
      response = await send('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${transport.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `quilt-form/${job.id}`,
        },
        body: JSON.stringify({ from: transport.from, to: [job.recipient], subject: job.subject, text: job.body }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      continue;
    }
    if (response.ok) await removeFormEmailCopy(env.DB, job.id);
    else console.warn('[form email] delivery API returned', response.status);
    await response.body?.cancel().catch(() => {});
  }
}
