// Disposição das bikes na sala do Studio, de cima para baixo como no desenho do
// Studio (22/12/2026): fileira de 4, de 3 e de 4. As bikes entram em ordem de número
// (a API já ordena: 1, 2, ..., 11), então a 11 é a última da direita da última fileira.
export const STUDIO_BIKE_ROWS = [4, 3, 4] as const;

// Se a aula tem exatamente as bikes da sala, devolve as fileiras; senão uma fileira
// só (a tela usa a grade comum), para não desenhar uma sala que não existe.
export function bikeRows<T>(items: readonly T[], rows: readonly number[] = STUDIO_BIKE_ROWS): T[][] | null {
  if (items.length !== rows.reduce((sum, n) => sum + n, 0)) return null;
  let start = 0;
  return rows.map(n => items.slice(start, start += n));
}
