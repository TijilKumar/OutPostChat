/**
 * Masks spoiler segments (`||...||`) and strips inline formatting markers
 * so spoilers never leak in chat list previews, reply quotes, or banners.
 */
export function formatPreviewText(raw: string): string {
  return raw
    .replace(/\|\|[\s\S]+?\|\|/g, '░░░░░░')
    .replace(/```[\s\S]*?\n?([\s\S]*?)```/g, (_m, inner: string) => inner.trim() || '[Code]')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*([^*\n]+?)\*/g, '$1')
    .replace(/`([^`\n]+?)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
