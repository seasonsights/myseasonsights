import { isValidEmailAddress } from "./emailService.js";

const retryableStatuses = new Set(["pending", "failed", "not_configured"]);

function statusKey(channel) {
  return channel === "admin" ? "adminEmailStatus" : "customerEmailStatus";
}

function isCustomerAcknowledgementApplicable(lead) {
  return isValidEmailAddress(lead.customFields?.email);
}

function safeFailureCode(error) {
  if (typeof error?.code === "string" && /^[A-Z0-9_-]{1,40}$/.test(error.code)) return error.code;
  if (Number.isInteger(error?.responseCode) && error.responseCode >= 400 && error.responseCode < 600) {
    return `SMTP_${error.responseCode}`;
  }
  return "DELIVERY_FAILED";
}

export function canRetryLeadEmail(lead) {
  return ["admin", "customer"].some((channel) => (
    retryableStatuses.has(lead?.[statusKey(channel)])
  ));
}

export function createLeadNotificationManager({ store, mailer, log = console.error }) {
  if (!store || !mailer) throw new TypeError("Lead notification storage and mailer are required.");

  async function deliver(lead, channel, allowedStatuses) {
    if (channel === "customer" && !isCustomerAcknowledgementApplicable(lead)) return;
    if (!allowedStatuses.has(lead[statusKey(channel)])) return;
    if (!await store.claimNotification(lead.id, channel)) return;

    if (!mailer.isConfigured) {
      await store.finishNotification(lead.id, channel, "not_configured", "SMTP_NOT_CONFIGURED");
      return;
    }

    let status = "sent";
    let failureCode = null;
    try {
      if (channel === "admin") await mailer.sendAdminNotification(lead);
      else await mailer.sendCustomerAcknowledgement(lead);
    } catch (error) {
      failureCode = safeFailureCode(error);
      const status = failureCode === "SMTP_NOT_CONFIGURED" || failureCode === "ADMIN_EMAIL_NOT_CONFIGURED"
        ? "not_configured"
        : "failed";
      await store.finishNotification(lead.id, channel, status, failureCode);
      log("Enquiry email delivery failed.", { leadId: lead.id, channel, status, code: failureCode });
      return;
    }
    await store.finishNotification(lead.id, channel, status, failureCode);
  }

  async function process(lead, { retry = false } = {}) {
    const allowedStatuses = retry
      ? new Set(["pending", "failed", "not_configured"])
      : new Set(["pending"]);
    for (const channel of ["admin", "customer"]) {
      try {
        await deliver(lead, channel, allowedStatuses);
      } catch (error) {
        log("Enquiry email notification state update failed.", {
          leadId: lead.id,
          channel,
          code: safeFailureCode(error),
        });
      }
    }
    return store.getLead(lead.id);
  }

  return {
    notifyNewLead(lead) {
      return process(lead);
    },
    retryFailedNotifications(lead) {
      return process(lead, { retry: true });
    },
  };
}
