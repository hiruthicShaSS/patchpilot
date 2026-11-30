import { getSettings, getSmtpUrl } from "./settings.js";
import { log } from "./log.js";

/** Send a notification to the account's webhook and/or email. Failures are logged, never thrown. */
export async function notify(accountId: number, subject: string, body: string): Promise<void> {
  const s = getSettings(accountId);
  if (s.notifyWebhook) {
    try {
      await fetch(s.notifyWebhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // `text` works for Slack/Mattermost, `content` for Discord; ntfy and generic receivers get the rest.
        body: JSON.stringify({ title: subject, message: body, text: `${subject}\n${body}`, content: `${subject}\n${body}` }),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      log.warn("Webhook notification failed", e);
    }
  }
  const smtpUrl = getSmtpUrl(accountId);
  if (s.notifyEmail && smtpUrl) {
    try {
      const nodemailer = await import("nodemailer");
      const t = nodemailer.createTransport(smtpUrl);
      const from = process.env.PATCHPILOT_MAIL_FROM || s.notifyEmail;
      await t.sendMail({ from: `PatchPilot <${from}>`, to: s.notifyEmail, subject, text: body });
    } catch (e) {
      log.warn("Email notification failed", e);
    }
  }
}
