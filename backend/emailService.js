import nodemailer from "nodemailer";

const emailPattern = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export function isValidEmailAddress(value) {
  return typeof value === "string" &&
    value.length <= 254 &&
    emailPattern.test(value.trim());
}

function messageText(lead) {
  const customMessage = lead.customFields?.message || lead.customFields?.notes;
  return typeof customMessage === "string" && customMessage.trim()
    ? customMessage.trim().slice(0, 1000)
    : "The customer has requested help planning a trip.";
}

function emailDetails(lead) {
  return [
    `Name: ${lead.name || "Not provided"}`,
    `Destination/package: ${lead.destination || "Not provided"}`,
    `Travel date: ${lead.travelDate || "Not provided"}`,
    `Phone: ${lead.phone || "Not provided"}`,
    `Email: ${lead.customFields?.email || "Not provided"}`,
    `Travelers: ${lead.travelers || "Not provided"}`,
    `Message: ${messageText(lead)}`,
  ].join("\n");
}

function safeMessageId(leadId, kind, fromAddress) {
  const domain = fromAddress.split("@")[1];
  return `<${leadId}.${kind}@${domain}>`;
}

function getSenderAddress(value) {
  const sender = String(value || "").trim();
  if (/[\r\n]/.test(sender)) return "";
  const match = /^(.*?)<([^<>]+)>$/.exec(sender);
  const address = match ? match[2].trim() : sender;
  const displayName = match?.[1].trim() || "";
  if (displayName.length > 120 || !isValidEmailAddress(address)) return "";
  return address;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function configurationError(code) {
  const error = new Error("Email delivery is not configured.");
  error.code = code;
  return error;
}

export function createSmtpEmailService({
  env = process.env,
  createTransport = nodemailer.createTransport,
} = {}) {
  const port = Number(env.SMTP_PORT);
  const secureValue = String(env.SMTP_SECURE || "").toLowerCase();
  const from = String(env.EMAIL_FROM || "").trim();
  const fromAddress = getSenderAddress(from);
  const adminTo = String(env.ADMIN_NOTIFICATION_EMAIL || "").trim();
  const smtpConfigured = Boolean(
    env.SMTP_HOST?.trim() &&
    Number.isInteger(port) && port > 0 && port <= 65535 &&
    ["true", "false"].includes(secureValue) &&
    env.SMTP_USER &&
    env.SMTP_PASSWORD &&
    fromAddress,
  );
  const transporter = smtpConfigured
    ? createTransport({
      host: env.SMTP_HOST.trim(),
      port,
      secure: secureValue === "true",
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    })
    : null;

  return {
    isConfigured: Boolean(transporter),
    async sendAdminNotification(lead) {
      if (!transporter) throw configurationError("SMTP_NOT_CONFIGURED");
      if (!isValidEmailAddress(adminTo)) throw configurationError("ADMIN_EMAIL_NOT_CONFIGURED");
      await transporter.sendMail({
        from,
        to: adminTo,
        replyTo: isValidEmailAddress(lead.customFields?.email) ? lead.customFields.email.trim() : undefined,
        subject: "New SeasonSights travel enquiry",
        messageId: safeMessageId(lead.id, "admin", fromAddress),
        headers: { "X-SeasonSights-Lead-ID": lead.id },
        text: `A new travel enquiry was submitted on SeasonSights.\n\n${emailDetails(lead)}`,
      });
    },
    async sendCustomerAcknowledgement(lead) {
      const customerEmail = lead.customFields?.email;
      if (!isValidEmailAddress(customerEmail)) return;
      if (!transporter) throw configurationError("SMTP_NOT_CONFIGURED");
      await transporter.sendMail({
        from,
        to: customerEmail.trim(),
        replyTo: isValidEmailAddress(adminTo) ? adminTo : undefined,
        subject: "We received your SeasonSights travel enquiry",
        messageId: safeMessageId(lead.id, "customer", fromAddress),
        headers: { "X-SeasonSights-Lead-ID": lead.id },
        text: `Hello ${lead.name || "there"},\n\nThank you for contacting SeasonSights. We received your trip enquiry and our team will follow up.\n\n${emailDetails(lead)}\n\nSeasonSights`,
      });
    },
    async sendAdminPasswordReset({ to, resetUrl, expiresInMinutes }) {
      if (!transporter) throw configurationError("SMTP_NOT_CONFIGURED");
      if (!isValidEmailAddress(to)) throw configurationError("ADMIN_EMAIL_NOT_CONFIGURED");
      const recipient = to.trim();
      if (recipient.toLowerCase() === fromAddress.toLowerCase()) {
        throw configurationError("ADMIN_RESET_RECIPIENT_MUST_DIFFER_FROM_SENDER");
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(resetUrl);
      } catch {
        throw configurationError("ADMIN_RESET_URL_INVALID");
      }
      if (!["http:", "https:"].includes(parsedUrl.protocol)) {
        throw configurationError("ADMIN_RESET_URL_INVALID");
      }

      const safeUrl = escapeHtml(parsedUrl.toString());
      const expiration = Number.isInteger(expiresInMinutes) ? expiresInMinutes : 30;
      await transporter.sendMail({
        from,
        to: recipient,
        subject: "Reset your SeasonSights admin password",
        text: [
          "A request was made to reset the SeasonSights admin password.",
          `Use this one-time link within ${expiration} minutes:`,
          parsedUrl.toString(),
          "If you did not request this, you can ignore this email.",
        ].join("\n\n"),
        html: `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#f4f6f2;font-family:Arial,sans-serif;color:#234f59">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:32px 12px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fffefa;border:1px solid #e5e9df;border-radius:16px">
          <tr><td style="padding:36px 32px;text-align:center">
            <p style="margin:0 0 10px;color:#67857d;font-size:12px;font-weight:bold;letter-spacing:2px;text-transform:uppercase">SeasonSights · Secure access</p>
            <h1 style="margin:0 0 16px;color:#134d59;font-family:Georgia,serif;font-size:28px">Reset your password</h1>
            <p style="margin:0 auto 26px;max-width:420px;color:#60777a;font-size:15px;line-height:1.6">A password reset was requested for the SeasonSights Admin Portal. Use the secure button below to choose a new password.</p>
            <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 auto 24px">
              <tr><td align="center" bgcolor="#17606c" style="border-radius:8px">
                <a href="${safeUrl}" style="display:inline-block;padding:14px 24px;border:1px solid #17606c;border-radius:8px;background:#17606c;color:#fff;text-decoration:none;font-size:14px;font-weight:bold">Reset password</a>
              </td></tr>
            </table>
            <p style="margin:24px 0 8px;color:#718582;font-size:13px">This one-time link expires in ${expiration} minutes.</p>
            <p style="margin:0;color:#718582;font-size:12px;line-height:1.6">If you did not request this change, ignore this email. Your password will remain unchanged.</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`,
      });
    },
  };
}
