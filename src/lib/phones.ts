// Turns the admin's "phone as shown" text (one number per line) into callable numbers.
// The tel: number is read from each line's digits; a line without digits falls back to site.phone.
export function phoneList(site: { phone: string; phoneLabel: string }) {
  return site.phoneLabel
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((label) => {
      const digits = label.replace(/\D/g, "");
      const tel = !digits ? site.phone : digits.startsWith("995") ? `+${digits}` : digits.length === 9 ? `+995${digits}` : digits;
      return { label, tel };
    });
}
