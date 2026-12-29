// Google sign-in and the companies kept in that account. Loaded only by lib/firebase.ts, and only when somebody uses it:
// this file is what contacts Google.
import { initializeApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import firebaseConfig from "../firebase-applet-config.json";
import type { Dataset } from "../api/types";
import { newerThanSeen } from "./googleCopy";

export const firebaseApp = initializeApp(firebaseConfig);
export const auth = getAuth(firebaseApp);
export const db = getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

/** Says what failed in words a planner can act on. */
export function handleFirestoreError(error: unknown, operationType: OperationType, _path: string | null): never {
  if (error instanceof StaleCopy) throw error;
  const code = (error as { code?: string })?.code ?? "";
  const doing = operationType === "list" || operationType === "get" ? "read" : operationType === "delete" ? "delete" : "save";
  throw new Error(code === "permission-denied" ? `Google refused to ${doing} this company. Sign out of Google, sign in again and retry.`
    : code === "unavailable" ? `Google could not be reached, so nothing was ${doing === "read" ? "read" : `${doing}d`}. Check the connection and retry.`
      : `Could not ${doing} the company: ${error instanceof Error ? error.message : String(error)}`);
}

/** The copy in the Google account was saved by another device after this one last read it. */
export class StaleCopy extends Error {}

export interface CloudCompanyMeta {
  id: string;
  ownerId: string;
  name: string;
  currency: string;
  locationsCount: number;
  productsCount: number;
  updatedAt: string;
}

const VALID_THEMES = new Set(["light", "classic", "noir", "sepia", "water"]);
const VALID_FONTS = new Set(["jakarta", "inter"]);

function currentPrefs(): { theme: string; font: string } {
  const rawTheme = typeof document !== "undefined" ? document.documentElement.dataset.theme : "light";
  const rawFont = typeof document !== "undefined" ? document.documentElement.dataset.font : "jakarta";
  return {
    theme: rawTheme && VALID_THEMES.has(rawTheme) ? rawTheme : "light",
    font: rawFont && VALID_FONTS.has(rawFont) ? rawFont : "jakarta",
  };
}

/** Recursively strip undefined values and non-finite numbers so Firestore stores a clean native Map. */
function sanitizeForFirestore(val: unknown): unknown {
  if (val === undefined) return null;
  if (val === null) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string" || typeof val === "boolean") return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeForFirestore(item));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = sanitizeForFirestore(v);
    }
    return out;
  }
  return null;
}

function makeStableCompanyId(name: string, existingId?: string): string {
  if (existingId && /^[a-zA-Z0-9_-]{1,128}$/.test(existingId)) return existingId;
  const slug = (name || "company")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${slug || "company"}_${rand}`;
}

function formatTs(ts: unknown): string {
  if (ts instanceof Timestamp) return ts.toDate().toISOString();
  if (ts && typeof ts === "object" && "toDate" in ts && typeof (ts as { toDate: () => Date }).toDate === "function") {
    return (ts as { toDate: () => Date }).toDate().toISOString();
  }
  return typeof ts === "string" ? ts : new Date().toISOString();
}

/** Create or update the owning user's profile doc at /users/{uid} (required before saving companies). */
export async function ensureUserProfile(user: User): Promise<void> {
  const path = `users/${user.uid}`;
  const ref = doc(db, "users", user.uid);
  const prefs = currentPrefs();
  const displayName = (user.displayName || user.email?.split("@")[0] || "Planner").slice(0, 120);
  const email = (user.email || "").slice(0, 254);
  if (!email) return;
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email,
        displayName,
        theme: prefs.theme,
        font: prefs.font,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        email,
        displayName,
        theme: prefs.theme,
        font: prefs.font,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function signInWithGoogle(): Promise<User> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  const cred = await signInWithPopup(auth, provider);
  await ensureUserProfile(cred.user);
  return cred.user;
}

export async function signOutGoogle(): Promise<void> {
  await signOut(auth);
}

/** Tells `cb` who is signed in, now and on every change. */
export function watchUser(cb: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, cb);
}

export async function listCloudCompaniesPage(
  uid: string,
  maxItems = 100,
): Promise<{ companies: CloudCompanyMeta[]; hasMore: boolean }> {
  const path = `users/${uid}/companies`;
  const cap = Math.max(1, Math.min(500, Math.trunc(maxItems)));
  try {
    const q = query(
      collection(db, "users", uid, "companies"),
      where("ownerId", "==", uid),
      limit(cap + 1),
    );
    const snap = await getDocs(q);
    const hasMore = snap.docs.length > cap;
    const companies = snap.docs
      .slice(0, cap)
      .map((d) => {
        const data = d.data();
        return {
          id: String(data.id || d.id),
          ownerId: String(data.ownerId || uid),
          name: String(data.name || "Untitled Company"),
          currency: String(data.currency || "INR"),
          locationsCount: Number(data.locationsCount ?? 0),
          productsCount: Number(data.productsCount ?? 0),
          updatedAt: formatTs(data.updatedAt),
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { companies, hasMore };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function listCloudCompanies(uid: string): Promise<CloudCompanyMeta[]> {
  return (await listCloudCompaniesPage(uid, 100)).companies;
}

export async function saveCloudCompany(
  user: User,
  ds: Dataset,
  existingId?: string,
  /** `updatedAt` of the copy this browser last read or saved; a newer one is never written over. */
  seenAt?: string | null,
): Promise<CloudCompanyMeta> {
  await ensureUserProfile(user);
  const companyId = makeStableCompanyId(ds.settings.company_name || "Company", existingId);
  const path = `users/${user.uid}/companies/${companyId}`;
  const cleanDataset = sanitizeForFirestore(ds) as Record<string, unknown>;
  const approxBytes = new Blob([JSON.stringify(cleanDataset)]).size;
  if (approxBytes > 900_000) {
    throw new Error(
      `This company is ${Math.round(approxBytes / 1024)} KB, which is more than the 900 KB a company in a Google account can take. Keep it on the server instead (Account), or drop old sales history first.`,
    );
  }
  const ref = doc(db, "users", user.uid, "companies", companyId);
  const name = (ds.settings.company_name || "Untitled Company").slice(0, 120);
  const currency = (ds.settings.currency || "INR").slice(0, 8);
  const locationsCount = Math.min(50000, Math.max(0, Math.trunc(ds.locations?.length ?? 0)));
  const productsCount = Math.min(50000, Math.max(0, Math.trunc(ds.products?.length ?? 0)));

  try {
    // read and write in one step, so two devices saving at once cannot both think they were first
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const body = { name, currency, locationsCount, productsCount, dataset: cleanDataset, updatedAt: serverTimestamp() };
      if (!snap.exists()) tx.set(ref, { id: companyId, ownerId: user.uid, ...body, createdAt: serverTimestamp() });
      else if (newerThanSeen(formatTs(snap.data().updatedAt), seenAt)) {
        throw new StaleCopy(`“${name}” was saved from another device after this one last read it. Open that copy first, or save this one as a new copy.`);
      } else tx.update(ref, body);
    });
    const now = await getDoc(ref);
    return {
      id: companyId,
      ownerId: user.uid,
      name,
      currency,
      locationsCount,
      productsCount,
      updatedAt: formatTs(now.data()?.updatedAt),
    };
  } catch (error) {
    handleFirestoreError(error, snapSafeOp(existingId), path);
  }
}

function snapSafeOp(existingId?: string): OperationType {
  return existingId ? OperationType.UPDATE : OperationType.CREATE;
}

export async function loadCloudCompany(uid: string, companyId: string): Promise<Dataset> {
  const path = `users/${uid}/companies/${companyId}`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "companies", companyId));
    if (!snap.exists()) throw new Error("it is no longer there");
    const data = snap.data();
    if (!data.dataset || typeof data.dataset !== "object") {
      throw new Error("the saved copy holds no data");
    }
    return data.dataset as Dataset;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function deleteCloudCompany(uid: string, companyId: string): Promise<void> {
  const path = `users/${uid}/companies/${companyId}`;
  try {
    await deleteDoc(doc(db, "users", uid, "companies", companyId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
