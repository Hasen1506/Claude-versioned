// A split-flap board, as in a railway station: a letter that changes flips through others until it is right. The rows are
// drawn once and the letters put in directly, so a turning board does not redraw the page around it. The board is for the
// eye; whoever uses it says the same in words beside it.
import { useEffect, useRef } from "react";

const LETTERS = "ABCDEFGHIKLMNOPRSTUW0123456789", STEP = 75;
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function FlapBoard({ lines, width, tone }: { lines: string[]; width: number; tone?: (row: number, column: number) => string }) {
  const board = useRef<HTMLDivElement>(null), first = useRef(true);
  const said = lines.join("\n");
  useEffect(() => {
    const cells = [...(board.current?.querySelectorAll<HTMLElement>("i") ?? [])], left = new Map<HTMLElement, { to: string; n: number }>();
    said.split("\n").forEach((line, r) => {
      for (let c = 0; c < width; c++) {
        const cell = cells[r * width + c], to = line[c] ?? " ";
        if (cell.textContent === to || (first.current && to === " ")) continue;
        if (still()) cell.textContent = to;
        else left.set(cell, { to, n: 3 + Math.floor(Math.random() * 4) + (first.current ? Math.floor(c / 5) + r : 0) });
      }
    });
    first.current = false;
    if (!left.size) return;
    const timer = setInterval(() => {
      for (const [cell, x] of left) {
        cell.classList.toggle("flip");
        cell.textContent = --x.n <= 0 ? x.to : LETTERS[Math.floor(Math.random() * LETTERS.length)];
        if (x.n <= 0) { cell.classList.remove("flip"); left.delete(cell); }
      }
      if (!left.size) clearInterval(timer);
    }, STEP);
    return () => { clearInterval(timer); for (const [cell, x] of left) { cell.textContent = x.to; cell.classList.remove("flip"); } };
  }, [said, width]);
  return (
    <div className="flaps" ref={board} aria-hidden>
      {lines.map((_, r) => <div key={r} className="flap-row">{Array.from({ length: width }, (_x, c) => <i key={c} className={tone?.(r, c)} />)}</div>)}
    </div>
  );
}
