// Accord en nombre, règle française : 0 et 1 au singulier.
export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n >= 2 ? pluralForm : singular}`;
}
