import assert from "node:assert/strict";
import { test } from "node:test";
import { createSmtpEmailService } from "./emailService.js";
import { createLeadNotificationManager } from "./leadNotifications.js";
import { createWhatsAppChatUrl } from "../frontend/src/whatsapp.js";

const leadTemplate = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  name: "Test Traveller",
  phone: "+91 9876543210",
  destination: "Domestic tour",
  travelDate: "2027-05-10",
  travelers: "2 Adults",
  customFields: {
    email: "traveller@example.com",
    message: "Please share family itinerary details.",
  },
  adminEmailStatus: "pending",
  customerEmailStatus: "pending",
  adminEmailError: "",
  customerEmailError: "",
};

function createMemoryNotificationStore(lead) {
  return {
    async getLead(id) {
      return id === lead.id ? lead : null;
    },
    async claimNotification(id, channel) {
      const key = channel === "admin" ? "adminEmailStatus" : "customerEmailStatus";
      if (id !== lead.id || !["pending", "failed", "not_configured"].includes(lead[key])) return false;
      lead[key] = "sending";
      return true;
    },
    async finishNotification(id, channel, status, failureCode) {
      const key = channel === "admin" ? "adminEmailStatus" : "customerEmailStatus";
      const errorKey = channel === "admin" ? "adminEmailError" : "customerEmailError";
      if (id !== lead.id || lead[key] !== "sending") return;
      lead[key] = status;
      lead[errorKey] = failureCode || "";
    },
  };
}

test("sends plain-text administrator and customer emails with enquiry details", async () => {
  const sentMessages = [];
  let transportOptions;
  const mailer = createSmtpEmailService({
    env: {
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "587",
      SMTP_SECURE: "false",
      SMTP_USER: "smtp-user",
      SMTP_PASSWORD: "smtp-password",
      EMAIL_FROM: "My SeasonSights <no-reply@example.com>",
      ADMIN_NOTIFICATION_EMAIL: "admin@example.com",
    },
    createTransport(options) {
      transportOptions = options;
      return { async sendMail(message) { sentMessages.push(message); } };
    },
  });

  assert.equal(mailer.isConfigured, true);
  assert.equal(transportOptions.auth.pass, "smtp-password");
  await mailer.sendAdminNotification(leadTemplate);
  await mailer.sendCustomerAcknowledgement(leadTemplate);

  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].to, "admin@example.com");
  assert.equal(sentMessages[1].to, "traveller@example.com");
  for (const message of sentMessages.slice(0, 2)) {
    assert.match(message.text, /Test Traveller/);
    assert.match(message.text, /Domestic tour/);
    assert.match(message.text, /2027-05-10/);
    assert.match(message.text, /\+91 9876543210/);
    assert.match(message.text, /Please share family itinerary details/);
    assert.doesNotMatch(message.text, /smtp-password/);
    assert.match(message.messageId, /123e4567-e89b-42d3-a456-426614174000/);
  }

  await mailer.sendAdminPasswordReset({
    to: "profile-admin@example.com",
    resetUrl: "https://admin.example.com/admin/?resetToken=private-reset-token",
    expiresInMinutes: 30,
  });
  assert.equal(sentMessages.length, 3);
  assert.equal(sentMessages[2].to, "profile-admin@example.com");
  assert.match(sentMessages[2].subject, /reset your SeasonSights admin password/i);
  assert.match(sentMessages[2].html, /Reset password/);
  assert.match(sentMessages[2].html, /bgcolor="#17606c"/);
  assert.doesNotMatch(sentMessages[2].html, /copy this address into your browser/i);
  assert.match(sentMessages[2].html, /private-reset-token/);
  assert.match(sentMessages[2].text, /30 minutes/);
  assert.equal(sentMessages[2].from, "My SeasonSights <no-reply@example.com>");
  await assert.rejects(
    mailer.sendAdminPasswordReset({
      to: "no-reply@example.com",
      resetUrl: "https://admin.example.com/admin/?resetToken=another-private-token",
      expiresInMinutes: 30,
    }),
    { code: "ADMIN_RESET_RECIPIENT_MUST_DIFFER_FROM_SENDER" },
  );
  assert.equal(sentMessages.length, 3);
});

test("does not attempt delivery when SMTP is not configured", async () => {
  const mailer = createSmtpEmailService({ env: {} });
  assert.equal(mailer.isConfigured, false);
  await assert.rejects(mailer.sendAdminNotification(leadTemplate), { code: "SMTP_NOT_CONFIGURED" });
});

test("retries only failed recipients and does not resend a successful notification", async () => {
  const lead = structuredClone(leadTemplate);
  let adminSends = 0;
  let customerSends = 0;
  const logs = [];
  const manager = createLeadNotificationManager({
    store: createMemoryNotificationStore(lead),
    log: (...args) => logs.push(args),
    mailer: {
      isConfigured: true,
      async sendAdminNotification() { adminSends += 1; },
      async sendCustomerAcknowledgement() {
        customerSends += 1;
        if (customerSends === 1) {
          const error = new Error("private provider response");
          error.code = "ECONNECTION";
          throw error;
        }
      },
    },
  });

  const afterFirstAttempt = await manager.notifyNewLead(lead);
  assert.equal(afterFirstAttempt.id, leadTemplate.id);
  assert.equal(afterFirstAttempt.name, leadTemplate.name);
  assert.equal(afterFirstAttempt.adminEmailStatus, "sent");
  assert.equal(afterFirstAttempt.customerEmailStatus, "failed");
  assert.equal(afterFirstAttempt.customerEmailError, "ECONNECTION");
  assert.equal(JSON.stringify(afterFirstAttempt).includes("private provider response"), false);
  await manager.notifyNewLead(afterFirstAttempt);
  assert.equal(adminSends, 1);
  assert.equal(customerSends, 1);

  const afterRetry = await manager.retryFailedNotifications(afterFirstAttempt);
  assert.equal(afterRetry.adminEmailStatus, "sent");
  assert.equal(afterRetry.customerEmailStatus, "sent");
  assert.equal(adminSends, 1);
  assert.equal(customerSends, 2);

  await manager.retryFailedNotifications(afterRetry);
  assert.equal(adminSends, 1);
  assert.equal(customerSends, 2);
  assert.equal(logs.length, 1);
});

test("does not send customer acknowledgement without a valid customer email", async () => {
  const lead = { ...structuredClone(leadTemplate), customFields: {}, customerEmailStatus: "not_applicable" };
  let customerSends = 0;
  const manager = createLeadNotificationManager({
    store: createMemoryNotificationStore(lead),
    log: () => {},
    mailer: {
      isConfigured: true,
      async sendAdminNotification() {},
      async sendCustomerAcknowledgement() { customerSends += 1; },
    },
  });

  const updated = await manager.notifyNewLead(lead);
  assert.equal(updated.adminEmailStatus, "sent");
  assert.equal(updated.customerEmailStatus, "not_applicable");
  assert.equal(customerSends, 0);
});

test("creates an official WhatsApp click-to-chat URL with encoded enquiry context", () => {
  const url = createWhatsAppChatUrl("+91 (98765) 43210", "Hello, I need a family itinerary.");
  assert.equal(
    url,
    "https://wa.me/919876543210?text=Hello%2C%20I%20need%20a%20family%20itinerary.",
  );
  assert.equal(createWhatsAppChatUrl("12345", "Hello"), null);
});
