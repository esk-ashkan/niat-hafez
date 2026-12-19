export function validateInterpretation(raw: string): string | null {
  let text = raw.trim();
  if (!text || text.length > 5000) return null;

  // The prompt requests free-form prose, not section headings. Remove optional
  // Markdown fences, then validate the content without requiring line breaks.
  text = text
    .replace(/^```(?:text|markdown)?\s*/i, "")
    .replace(/\s*```$/, "")
    .replace(/\r\n?/g, "\n")
    .trim();

  if (text.length < 60) return null;

  const words = text.split(/\s+/).filter(Boolean);
  // The prompt asks for at most 120 words. A small tolerance avoids rejecting
  // otherwise useful Persian output because of tokenization differences.
  if (words.length > 140) return null;

  return text;
}
