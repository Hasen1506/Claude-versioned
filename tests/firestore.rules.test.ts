import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const rules = fs.readFileSync("firestore.rules", "utf8");
const blueprint = JSON.parse(fs.readFileSync("firebase-blueprint.json", "utf8"));

describe("Firestore Security Rules — Eight Pillars & Dirty Dozen Verification", () => {
  it("DD-01: enforces rules_version = '2' and default-deny catch-all first", () => {
    assert.ok(rules.includes("rules_version = '2';"));
    const catchAllIdx = rules.indexOf("match /{document=**}");
    const usersIdx = rules.indexOf("match /users/{userId}");
    assert.ok(catchAllIdx > 0 && catchAllIdx < usersIdx);
    assert.ok(rules.includes("allow read, write: if false;"));
  });

  it("DD-02: isolates user PII strictly to owner and permanently disables list on /users", () => {
    assert.ok(rules.includes("allow get: if isValidId(userId) && isOwner(userId);"));
    assert.ok(rules.includes("allow list: if false;"));
  });

  it("DD-03: requires verified email on all writes (blocks unverified email spoofing)", () => {
    assert.ok(rules.includes("request.auth.token.email_verified == true"));
    const createCount = (rules.match(/allow create: if isVerified\(\)/g) ?? []).length;
    const updateCount = (rules.match(/allow update: if isVerified\(\)/g) ?? []).length;
    assert.equal(createCount, 2);
    assert.equal(updateCount, 2);
  });

  it("DD-04: validates path IDs against regex and <= 128 size (ID poisoning guard)", () => {
    assert.ok(rules.includes("id.size() <= 128 && id.matches('^[a-zA-Z0-9_\\\\-]+$')"));
  });

  it("DD-05: blocks shadow fields on create & update via hasOnly + affectedKeys().hasOnly", () => {
    assert.ok(rules.includes("data.keys().hasOnly(['uid', 'email', 'displayName', 'theme', 'font', 'createdAt', 'updatedAt'])"));
    assert.ok(rules.includes("data.keys().hasOnly(['id', 'ownerId', 'name', 'currency', 'locationsCount', 'productsCount', 'dataset', 'createdAt', 'updatedAt'])"));
    assert.ok(rules.includes("affectedKeys().hasOnly(['displayName', 'email', 'theme', 'font', 'updatedAt'])"));
    assert.ok(rules.includes("affectedKeys().hasOnly(['name', 'currency', 'locationsCount', 'productsCount', 'dataset', 'updatedAt'])"));
  });

  it("DD-06: enforces server timestamps (request.time) and immutable ownerId/createdAt", () => {
    assert.ok(rules.includes("incoming().createdAt == request.time"));
    assert.ok(rules.includes("incoming().updatedAt == request.time"));
    assert.ok(rules.includes("incoming().ownerId == existing().ownerId"));
    assert.ok(rules.includes("incoming().createdAt == existing().createdAt"));
  });

  it("DD-07: enforces Master Gate exists() on parent user profile for company subcollection", () => {
    assert.ok(rules.includes("exists(/databases/$(database)/documents/users/$(userId))"));
  });

  it("DD-08: enforces rule-side owner filter on allow list for companies (no client trust)", () => {
    assert.ok(rules.includes("allow list: if isOwner(userId) && existing().ownerId == request.auth.uid;"));
  });

  it("DD-09: keeps firebase-blueprint.json synchronized with every matched collection", () => {
    assert.ok(blueprint.entities.UserProfile);
    assert.ok(blueprint.entities.CloudCompany);
    assert.ok(blueprint.firestore["/users/{userId}"]);
    assert.ok(blueprint.firestore["/users/{userId}/companies/{companyId}"]);
    assert.deepEqual(blueprint.entities.UserProfile.properties.theme.enum, ["light", "classic", "noir", "sepia"]);
    assert.deepEqual(blueprint.entities.UserProfile.properties.font.enum, ["jakarta", "inter"]);
  });
});
