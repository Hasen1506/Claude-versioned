// Firebase Auth (Google Sign-In) & Cloud Firestore Enterprise Persistence for SAPINAXIS 67.
import { useEffect, useState } from "react";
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
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import firebaseConfig from "../firebase-applet-config.json";
import type { Dataset } from "../api/types";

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

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Validate Firestore connection on startup
async function testConnection() {
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
  }
}
void testConnection();

export interface CloudCompanyMeta {
  id: string;
  ownerId: string;
  name: string;
  currency: string;
  locationsCount: number;
  productsCount: number;
  updatedAt: string;
}

const VALID_THEMES = new Set(["light", "classic", "noir", "sepia"]);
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

/** Reactive Firebase Auth state hook with authReady guard. */
export function useFirebaseAuth(): { authReady: boolean; user: User | null } {
  const [state, setState] = useState<{ authReady: boolean; user: User | null }>({
    authReady: false,
    user: auth.currentUser,
  });
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setState({ authReady: true, user: u });
      if (u && u.emailVerified) {
        void ensureUserProfile(u).catch(() => {
          /* surfaced on explicit cloud action */
        });
      }
    });
    return unsub;
  }, []);
  return state;
}

export async function listCloudCompanies(uid: string): Promise<CloudCompanyMeta[]> {
  const path = `users/${uid}/companies`;
  try {
    const q = query(
      collection(db, "users", uid, "companies"),
      where("ownerId", "==", uid),
      limit(25),
    );
    const snap = await getDocs(q);
    return snap.docs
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
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudCompany(
  user: User,
  ds: Dataset,
  existingId?: string,
): Promise<CloudCompanyMeta> {
  await ensureUserProfile(user);
  const companyId = makeStableCompanyId(ds.settings.company_name || "Company", existingId);
  const path = `users/${user.uid}/companies/${companyId}`;
  const cleanDataset = sanitizeForFirestore(ds) as Record<string, unknown>;
  const approxBytes = new Blob([JSON.stringify(cleanDataset)]).size;
  if (approxBytes > 900_000) {
    throw new Error(
      `This company dataset is ${Math.round(approxBytes / 1024)} KB, which exceeds the 900 KB Firestore single-document limit. Export JSON or trim old history rows first.`,
    );
  }
  const ref = doc(db, "users", user.uid, "companies", companyId);
  const name = (ds.settings.company_name || "Untitled Company").slice(0, 120);
  const currency = (ds.settings.currency || "INR").slice(0, 8);
  const locationsCount = Math.min(50000, Math.max(0, Math.trunc(ds.locations?.length ?? 0)));
  const productsCount = Math.min(50000, Math.max(0, Math.trunc(ds.products?.length ?? 0)));

  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        id: companyId,
        ownerId: user.uid,
        name,
        currency,
        locationsCount,
        productsCount,
        dataset: cleanDataset,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        name,
        currency,
        locationsCount,
        productsCount,
        dataset: cleanDataset,
        updatedAt: serverTimestamp(),
      });
    }
    return {
      id: companyId,
      ownerId: user.uid,
      name,
      currency,
      locationsCount,
      productsCount,
      updatedAt: new Date().toISOString(),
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
    if (!snap.exists()) throw new Error("Cloud company not found.");
    const data = snap.data();
    if (!data.dataset || typeof data.dataset !== "object") {
      throw new Error("Cloud company document is missing dataset payload.");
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
