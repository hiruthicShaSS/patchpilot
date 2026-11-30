import { getSetting } from "./db.js";
import { decrypt } from "./crypto.js";
import { getSettings } from "./settings.js";
import { log } from "./log.js";

/** Send a notification to the configured webhook and/or email. Failures are logged, never thrown. */
export async function notify(subject: string, body: string): Promise<void> {
  const s = getSettings();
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
  const enc = getSetting("smtp_url_enc");
  const smtpUrl = enc ? decrypt(enc) : process.env.PATCHPILOT_SMTP_URL;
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
