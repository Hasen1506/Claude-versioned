// The door to Google sign-in and the companies kept in a Google account. Nothing here contacts Google, or even loads the
// Firebase code, until somebody presses "Continue with Google" (or did so earlier in this browser).
import { useEffect, useState } from "react";
import type { User } from "firebase/auth";
import type { Dataset } from "../api/types";
import type { CloudCompanyMeta } from "./firebaseCore";
import { noteCopy, seenCopy } from "./googleCopy";

export type { CloudCompanyMeta } from "./firebaseCore";

const USED = "scp.google_used";
const used = () => { try { return localStorage.getItem(USED) === "1"; } catch { return false; } };
const core = () => import("./firebaseCore");

let now: { authReady: boolean; user: User | null } = { authReady: !used(), user: null };
const listeners = new Set<(s: typeof now) => void>();
let watching = false;

function watch() {
  if (watching) return;
  watching = true;
  core().then((c) => c.watchUser((user) => {
    now = { authReady: true, user };
    listeners.forEach((l) => l(now));
  })).catch(() => {
    watching = false;
    now = { authReady: true, user: null };
    listeners.forEach((l) => l(now));
  });
}

/** Who is signed in with Google. Says "nobody" at once, without asking Google, in a browser that never used it. */
export function useFirebaseAuth(): typeof now {
  const [state, setState] = useState(now);
  useEffect(() => {
    listeners.add(setState);
    setState(now);
    if (used()) watch();
    return () => { listeners.delete(setState); };
  }, []);
  return state;
}

export async function signInWithGoogle(): Promise<User> {
  const user = await (await core()).signInWithGoogle();
  try { localStorage.setItem(USED, "1"); } catch { /* asked again next time */ }
  watch();
  return user;
}

export async function signOutGoogle(): Promise<void> {
  await (await core()).signOutGoogle();
  try { localStorage.removeItem(USED); } catch { /* nothing kept */ }
}

export const listCloudCompanies = async (uid: string): Promise<CloudCompanyMeta[]> => (await core()).listCloudCompanies(uid);
export const listCloudCompaniesPage = async (uid: string, maxItems?: number): Promise<{ companies: CloudCompanyMeta[]; hasMore: boolean }> => (await core()).listCloudCompaniesPage(uid, maxItems);

export async function saveCloudCompany(user: User, ds: Dataset, existingId?: string): Promise<CloudCompanyMeta> {
  const saved = await (await core()).saveCloudCompany(user, ds, existingId, existingId ? seenCopy(existingId) : null);
  noteCopy(saved.id, saved.updatedAt);
  return saved;
}

export async function loadCloudCompany(uid: string, meta: CloudCompanyMeta): Promise<Dataset> {
  const ds = await (await core()).loadCloudCompany(uid, meta.id);
  noteCopy(meta.id, meta.updatedAt);
  return ds;
}

export const deleteCloudCompany = async (uid: string, id: string): Promise<void> => (await core()).deleteCloudCompany(uid, id);
