import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { createConfirmController } from "../scp/web/src/lib/confirmController.ts";
import { closestFromTarget, isEditableTarget, pageDocumentTitle, pageLabelFor } from "../scp/web/src/lib/domGuards.ts";
import { sanitizeCsvCell, toCsv } from "../scp/web/src/lib/tabular.ts";
import { createApp, generateRecoveryCodes, generateTotpSecret } from "../server.ts";

describe("Audit Hardening: Iframe-Safe ConfirmDialog Controller", () => {
  it("resolves queued confirmations strictly in FIFO order", async () => {
    const ctrl = createConfirmController();
    const seen: (string | null)[] = [];
    const unsub = ctrl.subscribe((cur) => seen.push(cur?.title ?? null));

    const p1 = ctrl.ask({ title: "Delete route?", message: "Undo brings it back.", tone: "danger" });
    const p2 = ctrl.ask({ title: "Open dataset?", message: "Replace current dataset." });

    assert.equal(ctrl.current()?.title, "Delete route?");
    assert.equal(ctrl.current()?.confirmLabel, "Delete");

    ctrl.respond(true);
    assert.equal(await p1, true);
    assert.equal(ctrl.current()?.title, "Open dataset?");
    assert.equal(ctrl.current()?.confirmLabel, "Continue");

    ctrl.respond(false);
    assert.equal(await p2, false);
    assert.equal(ctrl.current(), null);

    unsub();
    assert.deepEqual(seen, [null, "Delete route?", "Open dataset?", null]);
  });
});

describe("Audit Hardening: CSV Formula Injection Protection", () => {
  it("neutralizes dangerous leading characters while keeping valid negative numbers", () => {
    assert.equal(sanitizeCsvCell("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
    assert.equal(sanitizeCsvCell("+2+3"), "'+2+3");
    assert.equal(sanitizeCsvCell("@SUM(A1:A2)"), "'@SUM(A1:A2)");
    assert.equal(sanitizeCsvCell("-1+1"), "'-1+1");
    assert.equal(sanitizeCsvCell("\t=1"), "'\t=1");
    assert.equal(sanitizeCsvCell("-42.5"), "-42.5");
    assert.equal(sanitizeCsvCell(-120), "-120");
    assert.equal(sanitizeCsvCell("Coromandel Pumps"), "Coromandel Pumps");
  });

  it("produces RFC 4180 CSV with neutralized cells", () => {
    const csv = toCsv([
      ["SKU", "Note", "Delta"],
      ["PUMP-1", "=HYPERLINK(\"http://evil\")", -15.5],
    ]);
    assert.ok(csv.includes("\"'=HYPERLINK(\"\"http://evil\"\")\""));
    assert.ok(csv.includes(",-15.5"));
  });
});

describe("Audit Hardening: Cryptographic TOTP & Recovery Codes", () => {
  it("generates unique RFC 4648 Base32 TOTP secrets (never hardcoded)", () => {
    const s1 = generateTotpSecret(32);
    const s2 = generateTotpSecret(32);
    assert.match(s1, /^[A-Z2-7]{32}$/);
    assert.match(s2, /^[A-Z2-7]{32}$/);
    assert.notEqual(s1, "JBSWY3DPEHPK3PXP");
    assert.notEqual(s1, s2);
  });

  it("generates unique formatted recovery codes", () => {
    const c1 = generateRecoveryCodes(6);
    const c2 = generateRecoveryCodes(6);
    assert.equal(c1.length, 6);
    for (const code of c1) assert.match(code, /^SAP67-\d{4}-\d{4}$/);
    assert.notDeepEqual(c1, c2);
  });
});

describe("Audit Hardening: Zero Native Browser Dialogs/Popups in Frontend", () => {
  it("contains zero window.alert, window.confirm, or window.open calls in scp/web/src", () => {
    const root = path.resolve("scp/web/src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (/\bwindow\.(alert|confirm|open)\s*\(/.test(text)) {
            offenders.push(path.relative(root, full));
          }
        }
      }
    };
    walk(root);
    assert.deepEqual(offenders, []);
  });
});

describe("Audit Hardening: Express Security Headers & Company Access Control", () => {
  it("sets iframe-safe security headers, blocks cross-user IDOR on company sub-routes, and sanitizes malformed JSON", async () => {
    process.env.SCP_DISABLE_PERSIST = "1";
    const app = createApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. Security headers check
      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get("x-powered-by"), null);
      assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(healthRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
      assert.equal(healthRes.headers.get("x-frame-options"), null);

      // 2. Malformed JSON returns safe 400 without stack trace
      const badJsonRes = await fetch(`${base}/api/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad-json",
      });
      assert.equal(badJsonRes.status, 400);
      const badJsonBody = (await badJsonRes.json()) as { detail?: string };
      assert.equal(badJsonBody.detail, "Invalid request payload.");

      // 3. Cross-user company IDOR protection on /keys, /portal-links, /imports, /mail
      const ownerSign = await fetch(`${base}/api/auth/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: `owner-${Date.now()}@example.com`, name: "Owner", password: "StrongPassword123!" }),
      });
      assert.equal(ownerSign.status, 200);
      const ownerCookie = ownerSign.headers.get("set-cookie")?.split(";")[0] ?? "";

      const coRes = await fetch(`${base}/api/companies`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: ownerCookie },
        body: JSON.stringify({ dataset: { settings: { company_name: "Secret Corp" } } }),
      });
      assert.equal(coRes.status, 200);
      const co = (await coRes.json()) as { id: string };

      const intruderSign = await fetch(`${base}/api/auth/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: `intruder-${Date.now()}@example.com`, name: "Intruder", password: "StrongPassword123!" }),
      });
      assert.equal(intruderSign.status, 200);
      const intruderCookie = intruderSign.headers.get("set-cookie")?.split(";")[0] ?? "";

      for (const ep of ["keys", "portal-links", "imports", "mail"]) {
        const res = await fetch(`${base}/api/companies/${co.id}/${ep}`, {
          headers: { Cookie: intruderCookie },
        });
        assert.equal(res.status, 404, `Expected 404 for non-member on /${ep}, got ${res.status}`);
      }

      // Owner can still access their own company's keys
      const ownerKeysRes = await fetch(`${base}/api/companies/${co.id}/keys`, {
        headers: { Cookie: ownerCookie },
      });
      assert.equal(ownerKeysRes.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Audit Hardening: Safe DOM Target Guards & Document Titles", () => {
  it("never throws when global events fire on non-Element targets (window, document, null, text node)", () => {
    const windowLike = { addEventListener: () => {} };
    assert.equal(closestFromTarget(windowLike, "input"), null);
    assert.equal(isEditableTarget(windowLike), false);
    assert.equal(isEditableTarget(null), false);
    assert.equal(isEditableTarget(undefined), false);

    // Text node with parentElement that supports closest()
    const fakeInput = { tagName: "INPUT" } as unknown as Element;
    const textNodeLike = {
      parentElement: {
        closest: (sel: string) => (sel.includes("input") ? fakeInput : null),
      },
    };
    assert.equal(closestFromTarget(textNodeLike, "input, select"), fakeInput);
    assert.equal(isEditableTarget(textNodeLike), true);
    assert.equal(isEditableTarget({ isContentEditable: true }), true);
  });

  it("formats canonical browser titles and breadcrumb labels across all personas and routes", () => {
    const samplePages = [
      { id: "home", label: "Overview" },
      { id: "schedule", label: "Detailed scheduling (PP/DS)" },
    ];
    assert.equal(pageLabelFor("executive", samplePages), "Executive Brief");
    assert.equal(pageLabelFor("verticals", samplePages), "Verticals Hub");
    assert.equal(pageLabelFor("msme", samplePages), "MSME Ops");
    assert.equal(pageLabelFor("schedule", samplePages), "Detailed scheduling (PP/DS)");
    assert.equal(pageLabelFor("custom", samplePages), "Custom");

    assert.equal(
      pageDocumentTitle("executive", samplePages, "Coromandel Pumps"),
      "Executive Brief · Coromandel Pumps — SAPINAXIS 67",
    );
    assert.equal(pageDocumentTitle("executive", samplePages), "Executive Brief — SAPINAXIS 67");
  });

  it("contains zero unguarded (e.target as HTMLElement).closest calls and enforces Noir logo contrast in CSS", () => {
    const root = path.resolve("scp/web/src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (/as\s+HTMLElement\)\??\.closest\(/.test(text)) {
            offenders.push(path.relative(root, full));
          }
        }
      }
    };
    walk(root);
    assert.deepEqual(offenders, []);

    const css = fs.readFileSync(path.resolve("scp/web/src/styles.css"), "utf8");
    assert.match(css, /:root\[data-theme="noir"\]\s+\.sx-logo-text/);
    assert.match(css, /:root\[data-theme="classic"\]\s+\.lp-root/);
    assert.match(css, /:root\[data-theme="noir"\]\s+\.lp-root/);
    assert.match(css, /:root\[data-theme="sepia"\]\s+\.lp-root/);

    const logoSrc = fs.readFileSync(path.resolve("scp/web/src/components/SapinaxisLogo.tsx"), "utf8");
    assert.ok(!/#06B6D4|#6366F1|#10B981/i.test(logoSrc), "Logo SVG should use theme CSS tokens instead of hardcoded neon hex gradients");
  });
});

