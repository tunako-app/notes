const DAY = 86_400_000;

/** "aujourd'hui à 09 h 12", "hier, 17 h 40", "10 déc. à 16 h 30". */
export function when(iso: string | undefined | null, now = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  const hm = `${String(d.getHours()).padStart(2, '0')} h ${String(d.getMinutes()).padStart(2, '0')}`;
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(now) - start(d)) / DAY);
  if (diff === 0) return `aujourd'hui à ${hm}`;
  if (diff === 1) return `hier à ${hm}`;
  return `${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} à ${hm}`;
}

export const day = (iso: string | undefined | null): string =>
  iso ? new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

export const longDate = (iso: string | undefined | null): string =>
  iso
    ? new Date(iso).toLocaleDateString('fr-FR', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      })
    : '';

export const initials = (name: string): string =>
  name
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');

export const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);

/** The id at the end of a URN. */
export const idOf = (urn: string): string => urn.split(':').pop() ?? urn;

/** A colour for a person's caret, from their id: stable, readable on white. */
export function colorOf(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `oklch(0.52 0.14 ${h})`;
}

/** "0 page", "1 page", "2 pages" (French counts 0 and 1 as singular). */
export const plural = (n: number, one: string, many: string): string => `${n} ${n > 1 ? many : one}`;
