export const BRL_FORMATTER = new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL',
});

/**
 * Formats a numeric value in Brazilian Real (R$ 1.234,56).
 * Safely handles null/undefined/NaN by falling back to 0.
 */
export function formatBrl(value: number | null | undefined): string {
  const safe = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return BRL_FORMATTER.format(safe);
}
