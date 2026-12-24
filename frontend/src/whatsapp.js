export function createWhatsAppChatUrl(phoneNumber, message) {
  const digits = String(phoneNumber || "").replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}
