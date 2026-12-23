/** The sample files' dates moved on by whole months, so that they are always about now (they were written in December 2026). */
export function broughtForward(grid: string[][], today: string): string[][] {
  const months = Math.max(0, (+today.slice(0, 4) - 2026) * 12 + +today.slice(5, 7) - 12);
  return grid.map((row) => row.map((c) => c.replace(/^(\d\d)\/(\d\d)\/(\d{4})$/, (_, d, m, y) => {
    const at = +y * 12 + +m - 1 + months, year = Math.floor(at / 12), month = (at % 12) + 1;
    return `${String(Math.min(+d, new Date(year, month, 0).getDate())).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`;
  })));
}
