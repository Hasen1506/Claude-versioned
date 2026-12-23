import test from "node:test";
import assert from "node:assert/strict";
import { getExample, listExamples } from "../server/examples.ts";
import { validateDataset } from "../server/engine/core.ts";

test("Gallery exposes all 12 production-ready Industry Digital Twins and every twin validates with 0 blocking errors", () => {
  const list = listExamples();
  assert.ok(list.length >= 12, `Expected at least 12 industry twins, got ${list.length}`);

  const newPacks = [
    "d2c_quick_commerce",
    "wholesale_distributor",
    "aerospace_mro_spares",
    "specialty_chemicals",
  ];
  for (const name of newPacks) {
    assert.ok(
      list.some((x) => x.name === name),
      `Expected industry twin ${name} in listExamples()`,
    );
  }

  for (const item of list) {
    const ds = getExample(item.name);
    assert.ok(ds, `getExample('${item.name}') returned null`);
    const v = validateDataset(ds);
    assert.equal(
      v.blocking,
      false,
      `Dataset '${item.name}' has blocking validation errors: ${JSON.stringify(v.issues.filter((i) => i.severity === "error"))}`,
    );
  }
});
