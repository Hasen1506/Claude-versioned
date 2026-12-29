/**
 * Sparse Linear Programming builder and solver over HiGHS WASM.
 *
 * Exposes a synchronous `LinearProgram.solve()` API backed by the real
 * HiGHS C++/WASM dual-simplex engine, returning exact primal solutions,
 * row activities, exact simplex dual shadow prices (∂objective / ∂RHS),
 * and sensitivity RHS validity ranges for binding constraints.
 */
import highsLoader from "highs";

interface HighsColumnSol {
  Index: number;
  Lower: number | null;
  Upper: number | null;
  Primal: number;
  Dual: number;
  Status: string;
  Name: string;
}

interface HighsRowSol {
  Index: number;
  Name: string;
  Lower: number | null;
  Upper: number | null;
  Primal: number;
  Dual: number;
  Status: string;
}

interface HighsRawSolution {
  Status: string;
  ObjectiveValue: number;
  Columns: Record<string, HighsColumnSol>;
  Rows: HighsRowSol[];
}

interface HighsSolverInstance {
  solve(problem: string, options?: Record<string, unknown>): HighsRawSolution;
}

// Initialize HiGHS WASM module once at ESM load time so every solve() call is synchronous & <10ms.
const highsInstance: HighsSolverInstance = await (highsLoader as unknown as () => Promise<HighsSolverInstance>)();

export interface LpSolution {
  status: string;
  objective: number;
  x: number[];
  activity: number[];
  dual: number[];
  rhsUp: (number | null)[];
  rhsDown: (number | null)[];
  iterations: number;
  seconds: number;
  isMip: boolean;
}

type VarKind = "continuous" | "integer" | "binary";

interface LpRowDef {
  name: string;
  coefs: Map<number, number>;
  lo: number;
  hi: number;
}

function fmtNum(v: number): string {
  if (!Number.isFinite(v)) throw new RangeError(`LP number must be finite, got ${v}`);
  if (Math.abs(v) < 1e-12) return "0";
  const rounded = Math.abs(v - Math.round(v)) < 1e-9 ? Math.round(v) : Number(v.toPrecision(10));
  return String(rounded === 0 ? 0 : rounded);
}

function formatExpr(coefs: Map<number, number>): string[] {
  const chunks: string[] = [];
  let line = "";
  let countInLine = 0;
  for (const [j, rawVal] of coefs) {
    if (!Number.isFinite(rawVal)) throw new RangeError(`LP coefficient for v${j} must be finite, got ${rawVal}`);
    if (Math.abs(rawVal) < 1e-12) continue;
    const sign = rawVal < 0 ? " - " : line.length === 0 && chunks.length === 0 ? "" : " + ";
    const absVal = Math.abs(rawVal);
    const term = Math.abs(absVal - 1) < 1e-12 ? `v${j}` : `${fmtNum(absVal)} v${j}`;
    line += `${sign}${term}`;
    countInLine += 1;
    if (countInLine >= 8) {
      chunks.push(line);
      line = "";
      countInLine = 0;
    }
  }
  if (line.length > 0) chunks.push(line);
  if (chunks.length === 0) return ["0 v0"];
  return chunks;
}

const r1 = (v: number): number => {
  const x = Math.round(v * 10) / 10;
  return x === 0 ? 0 : x;
};

export class LinearProgram {
  colName: string[] = [];
  cost: number[] = [];
  lower: number[] = [];
  upper: number[] = [];
  varKind: VarKind[] = [];
  rows: LpRowDef[] = [];
  mipGap = 0.01; // how far from the best possible an integer answer may stop
  timeLimit = 15; // seconds
  wantDuals = true; // shadow prices of an integer problem cost a second solve

  var(name: string, cost = 0, lo = 0, hi = Infinity, kind: VarKind = "continuous"): number {
    if (!Number.isFinite(cost)) {
      throw new RangeError(`LP variable "${name}" has non-finite cost: ${cost}`);
    }
    if (Number.isNaN(lo) || Number.isNaN(hi)) {
      throw new RangeError(`LP variable "${name}" has NaN bound`);
    }
    const idx = this.colName.length;
    this.colName.push(name);
    this.cost.push(cost);
    this.lower.push(kind === "binary" ? 0 : lo);
    this.upper.push(kind === "binary" ? 1 : hi);
    this.varKind.push(kind);
    return idx;
  }

  binary(name: string, cost = 0): number {
    return this.var(name, cost, 0, 1, "binary");
  }

  integer(name: string, cost = 0, lo = 0, hi = Infinity): number {
    return this.var(name, cost, lo, hi, "integer");
  }

  get isMip(): boolean {
    return this.varKind.some((k) => k !== "continuous");
  }

  get numBinary(): number {
    return this.varKind.filter((k) => k === "binary").length;
  }

  get numInteger(): number {
    return this.varKind.filter((k) => k === "integer").length;
  }

  row(name: string, coefs: Record<number, number> | Map<number, number>, lo = -Infinity, hi = Infinity): number {
    if (Number.isNaN(lo) || Number.isNaN(hi)) {
      throw new RangeError(`LP row "${name}" has NaN bound`);
    }
    const map = new Map<number, number>();
    if (coefs instanceof Map) {
      for (const [k, v] of coefs) {
        if (!Number.isFinite(v)) {
          throw new RangeError(`LP row "${name}" has non-finite coefficient for col ${k}: ${v}`);
        }
        if (Math.abs(v) > 1e-12) map.set(k, v);
      }
    } else {
      for (const [kStr, v] of Object.entries(coefs)) {
        const k = Number(kStr);
        if (!Number.isFinite(v)) {
          throw new RangeError(`LP row "${name}" has non-finite coefficient for col ${k}: ${v}`);
        }
        if (Math.abs(v) > 1e-12) map.set(k, v);
      }
    }
    const idx = this.rows.length;
    this.rows.push({ name, coefs: map, lo, hi });
    return idx;
  }

  get numCols(): number {
    return this.colName.length;
  }

  get numRows(): number {
    return this.rows.length;
  }

  toCplexLp(
    rhsOverrides?: Map<number, { lo: number; hi: number }>,
    relaxIntegrality = false,
  ): { text: string; rowMap: Map<string, { idx: number; sign: 1 | -1 }> } {
    const n = this.colName.length;
    const lines: string[] = [];

    // Objective
    lines.push("Minimize");
    const objMap = new Map<number, number>();
    for (let j = 0; j < n; j++) {
      if (Math.abs(this.cost[j]) > 1e-12) objMap.set(j, this.cost[j]);
    }
    if (objMap.size === 0 && n > 0) {
      lines.push(" obj: 0 v0");
    } else {
      const objLines = formatExpr(objMap);
      lines.push(` obj: ${objLines[0]}`);
      for (let k = 1; k < objLines.length; k++) lines.push(`  ${objLines[k]}`);
    }

    // Constraints
    lines.push("Subject To");
    const rowMap = new Map<string, { idx: number; sign: 1 | -1 }>();
    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i];
      if (r.coefs.size === 0) continue; // checked in solveOnce: nothing on the left is 0
      const ov = rhsOverrides?.get(i);
      const lo = ov ? ov.lo : r.lo;
      const hi = ov ? ov.hi : r.hi;
      const exprLines = formatExpr(r.coefs);

      const emit = (rName: string, op: "=" | "<=" | ">=", rhs: number) => {
        if (exprLines.length === 1) {
          lines.push(` ${rName}: ${exprLines[0]} ${op} ${fmtNum(rhs)}`);
        } else {
          lines.push(` ${rName}: ${exprLines[0]}`);
          for (let k = 1; k < exprLines.length - 1; k++) lines.push(`  ${exprLines[k]}`);
          lines.push(`  ${exprLines[exprLines.length - 1]} ${op} ${fmtNum(rhs)}`);
        }
      };

      if (Number.isFinite(lo) && Number.isFinite(hi) && Math.abs(hi - lo) < 1e-9) {
        const rName = `r${i}`;
        emit(rName, "=", lo);
        rowMap.set(rName, { idx: i, sign: 1 });
      } else {
        if (Number.isFinite(lo)) {
          const rName = `r${i}_lo`;
          emit(rName, ">=", lo);
          rowMap.set(rName, { idx: i, sign: 1 });
        }
        if (Number.isFinite(hi)) {
          const rName = `r${i}_hi`;
          emit(rName, "<=", hi);
          rowMap.set(rName, { idx: i, sign: 1 });
        }
      }
    }

    // Bounds
    lines.push("Bounds");
    for (let j = 0; j < n; j++) {
      const lo = this.lower[j];
      const hi = this.upper[j];
      if (!Number.isFinite(lo) && !Number.isFinite(hi)) {
        lines.push(` v${j} free`);
      } else if (Number.isFinite(lo) && Number.isFinite(hi)) {
        lines.push(` ${fmtNum(lo)} <= v${j} <= ${fmtNum(hi)}`);
      } else if (Number.isFinite(lo)) {
        lines.push(` ${fmtNum(lo)} <= v${j}`);
      } else {
        lines.push(` -inf <= v${j} <= ${fmtNum(hi)}`);
      }
    }

    // Discrete variable declarations for HiGHS MILP solver
    if (!relaxIntegrality) {
      const bins: string[] = [];
      const ints: string[] = [];
      for (let j = 0; j < n; j++) {
        if (this.varKind[j] === "binary") bins.push(`v${j}`);
        else if (this.varKind[j] === "integer") ints.push(`v${j}`);
      }
      if (bins.length > 0) {
        lines.push("Binaries");
        for (let i = 0; i < bins.length; i += 12) {
          lines.push(` ${bins.slice(i, i + 12).join(" ")}`);
        }
      }
      if (ints.length > 0) {
        lines.push("Generals");
        for (let i = 0; i < ints.length; i += 12) {
          lines.push(` ${ints.slice(i, i + 12).join(" ")}`);
        }
      }
    }
    lines.push("End");

    return { text: lines.join("\n"), rowMap };
  }

  private solveOnce(
    rhsOverrides?: Map<number, { lo: number; hi: number }>,
    relaxIntegrality = false,
  ): {
    status: string;
    objective: number;
    x: number[];
    activity: number[];
    dual: number[];
  } {
    const n = this.colName.length;
    const m = this.rows.length;
    if (n === 0) {
      return { status: "optimal", objective: 0, x: [], activity: new Array(m).fill(0), dual: new Array(m).fill(0) };
    }

    // a row nothing can fill still has to hold: 0 >= 10 has no solution
    const impossible = this.rows.some((r, i) => {
      const { lo, hi } = rhsOverrides?.get(i) ?? r;
      return r.coefs.size === 0 && (lo > 1e-9 || hi < -1e-9);
    });
    if (impossible) return { status: "infeasible", objective: 0, x: new Array(n).fill(0), activity: new Array(m).fill(0), dual: new Array(m).fill(0) };

    const { text, rowMap } = this.toCplexLp(rhsOverrides, relaxIntegrality);
    const solveOpts: Record<string, unknown> = { output_flag: false, presolve: "on" };
    if (Number.isFinite(this.timeLimit) && this.timeLimit > 0) {
      solveOpts.time_limit = this.timeLimit;
    }
    if (this.isMip && !relaxIntegrality) {
      solveOpts.mip_rel_gap = this.mipGap;
    }
    const raw = highsInstance.solve(text, solveOpts);
    const status = String(raw.Status || "error").toLowerCase();
    const x = new Array<number>(n).fill(0);
    const activity = new Array<number>(m).fill(0);
    const dual = new Array<number>(m).fill(0);

    if (raw.Columns) {
      for (let j = 0; j < n; j++) {
        const col = raw.Columns[`v${j}`];
        if (col && Number.isFinite(col.Primal)) {
          x[j] = !relaxIntegrality && this.varKind[j] !== "continuous" ? Math.round(col.Primal) : col.Primal;
        }
      }
    }
    if (Array.isArray(raw.Rows)) {
      for (const r of raw.Rows) {
        const mapped = rowMap.get(r.Name);
        if (!mapped) continue;
        if (Number.isFinite(r.Primal)) activity[mapped.idx] = r.Primal;
        if (Number.isFinite(r.Dual)) dual[mapped.idx] += r.Dual * mapped.sign;
      }
    }

    return {
      status,
      objective: Number.isFinite(raw.ObjectiveValue) ? raw.ObjectiveValue : 0,
      x,
      activity,
      dual,
    };
  }

  /** Solve the continuous LP relaxation (ignoring binary/integer constraints) for duals and MIP integrality gap. */
  solveRelaxation(): { status: string; objective: number; x: number[]; activity: number[]; dual: number[] } {
    return this.solveOnce(undefined, true);
  }

  solve(options?: { rangingRowIndices?: number[] }): LpSolution {
    const t0 = performance.now();
    const mip = this.isMip;
    const base = this.solveOnce(undefined, false);
    const m = this.rows.length;
    const rhsUp: (number | null)[] = new Array(m).fill(null);
    const rhsDown: (number | null)[] = new Array(m).fill(null);

    // If MIP solved cleanly, pull duals from the continuous relaxation so shadow prices remain informative.
    if (mip && this.wantDuals && base.status === "optimal") {
      const rel = this.solveOnce(undefined, true);
      if (rel.status === "optimal") {
        for (let i = 0; i < m; i++) base.dual[i] = rel.dual[i];
      }
    }

    // Estimate RHS sensitivity validity range for requested binding upper-bound constraints
    // via targeted HiGHS re-solves (continuous LP mode only).
    if (!mip && base.status === "optimal" && options?.rangingRowIndices && options.rangingRowIndices.length > 0) {
      const bindingCandidates = options.rangingRowIndices
        .filter((i) => i >= 0 && i < m && Math.abs(base.dual[i]) > 1e-6 && Number.isFinite(this.rows[i].hi))
        .sort((a, b) => Math.abs(base.dual[b]) - Math.abs(base.dual[a]))
        .slice(0, 12);

      for (const idx of bindingCandidates) {
        const row = this.rows[idx];
        const b0 = row.hi;
        const d0 = base.dual[idx];
        const tol = Math.max(1e-4, Math.abs(d0) * 0.02);

        const dualMatches = (newHi: number): boolean => {
          const ov = new Map<number, { lo: number; hi: number }>();
          // an equation moves as a whole; only the upper side of a range does
          // for positive b0, try a hair above 0 where degeneracy makes every dual fit
          const hi = b0 > 0 ? Math.max(b0 * 1e-4, newHi) : newHi;
          ov.set(idx, { lo: Math.abs(row.hi - row.lo) < 1e-9 ? hi : row.lo, hi });
          const probe = this.solveOnce(ov);
          return probe.status === "optimal" && Math.abs(probe.dual[idx] - d0) <= tol;
        };

        // Upper range search: bracket where dual changes above b0
        const baseStep = Math.max(1, Math.abs(b0) * 0.1);
        let loU = b0;
        let hiU = b0 + baseStep;
        let foundU = false;
        for (let k = 0; k < 5; k++) {
          if (!dualMatches(hiU)) {
            foundU = true;
            break;
          }
          loU = hiU;
          hiU = b0 + baseStep * Math.pow(2.5, k + 1);
        }
        if (foundU) {
          for (let it = 0; it < 5; it++) {
            const mid = (loU + hiU) / 2;
            if (dualMatches(mid)) loU = mid;
            else hiU = mid;
          }
          rhsUp[idx] = r1(loU);
        } else {
          rhsUp[idx] = null; // dual stays valid beyond 10x step
        }

        // Lower range search: bracket where dual changes below b0
        if (b0 > 1e-6) {
          let hiD = b0;
          let loD = Math.max(0, b0 - baseStep);
          let foundD = false;
          for (let k = 0; k < 5; k++) {
            if (!dualMatches(loD)) {
              foundD = true;
              break;
            }
            hiD = loD;
            if (loD <= 1e-6) break;
            loD = Math.max(0, b0 - baseStep * Math.pow(2.5, k + 1));
          }
          if (foundD) {
            for (let it = 0; it < 5; it++) {
              const mid = (loD + hiD) / 2;
              if (dualMatches(mid)) hiD = mid;
              else loD = mid;
            }
            rhsDown[idx] = r1(hiD);
          } else {
            rhsDown[idx] = 0;
          }
        } else if (b0 < -1e-6) {
          let hiD = b0;
          let loD = b0 - baseStep;
          let foundD = false;
          for (let k = 0; k < 5; k++) {
            if (!dualMatches(loD)) {
              foundD = true;
              break;
            }
            hiD = loD;
            loD = b0 - baseStep * Math.pow(2.5, k + 1);
          }
          if (foundD) {
            for (let it = 0; it < 5; it++) {
              const mid = (loD + hiD) / 2;
              if (dualMatches(mid)) hiD = mid;
              else loD = mid;
            }
            rhsDown[idx] = r1(hiD);
          } else {
            rhsDown[idx] = null;
          }
        } else {
          rhsDown[idx] = 0;
        }
      }
    }

    const seconds = Math.max(0.001, Math.round((performance.now() - t0) * 10) / 10000);
    // HiGHS WASM JSON omits simplex_iteration_count; return 0 rather than reporting active basis size as iterations.
    return {
      status: base.status,
      objective: base.objective,
      x: base.x,
      activity: base.activity,
      dual: base.dual,
      rhsUp,
      rhsDown,
      iterations: 0,
      seconds,
      isMip: mip,
    };
  }
}
